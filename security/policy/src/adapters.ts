import type { NonceStore } from "./approvals.ts";
import { evaluate, type CapabilityRequest, type TrustedContext } from "./engine.ts";
import { safeRelativePath } from "./paths.ts";
import { isOpenScope, type LoadedPolicy } from "./policy.ts";
import type { ReceiptLog } from "./receipts.ts";

/**
 * Connects the engine to the two components that ask for permission. The shapes
 * match `Authorize` of #16 and `PolicyPort` of #11, which are not imported.
 */
interface Principal {
  readonly id: string;
  readonly role: string;
}
export interface ActionQuery {
  readonly action: string;
  readonly resource: string;
  readonly principal: Principal;
  readonly project: string;
  readonly classification: string;
  readonly task: { readonly id: string; readonly purpose: string } | null;
  readonly policyVersion: string;
  readonly leaseEpoch: number | null;
  readonly target: string | null;
}
export interface ModelQuery {
  readonly operation: string;
  readonly resource: string;
  readonly principal: Principal;
  readonly project: string;
  readonly classification: string;
  readonly purpose: string;
}

/**
 * Remembers what each approval was used for. The orchestrator asks several
 * times about one promotion, so a nonce stays valid for that one use only.
 */
export interface BoundNonces {
  /** Atomic. True when the nonce is new, or was bound to the same use before. */
  bind(nonce: string, use: string): boolean;
}
export class MemoryBoundNonces implements BoundNonces {
  #uses = new Map<string, string>();
  bind(nonce: string, use: string): boolean {
    const known = this.#uses.get(nonce);
    if (known === undefined) this.#uses.set(nonce, use);
    return known === undefined || known === use;
  }
}

/** What the host knows about one question. All of it comes from the host's own state. */
export interface ActionFacts {
  context: Omit<TrustedContext, "nonces">;
  /** Whether the evidence that the decision links to was looked up and is unchanged. */
  evidenceResolved?: boolean;
  /** Digest of the exact decision record that is being applied. */
  decisionDigest?: string;
}

export interface AdapterOptions {
  loaded: LoadedPolicy;
  log?: ReceiptLog;
}

const DECISIONS: Record<string, { tool: string; type: string; on: string[] }> = {
  "repo.review": { tool: "review.submit", type: "patch", on: ["task", "path"] },
  "repo.promote": { tool: "patch.promote", type: "patch", on: ["task", "path"] },
  "gate.decide": { tool: "gate.decide", type: "gate", on: ["gate"] },
  "branch.adopt": { tool: "branch.adopt", type: "branch", on: ["branch"] },
};

function ask(
  { loaded, log }: AdapterOptions,
  tool: string,
  resource: CapabilityRequest["resource"],
  context: TrustedContext,
): { allow: boolean; reason: string } {
  const known = Object.hasOwn(loaded.policy.tools, tool) ? loaded.policy.tools[tool] : undefined;
  // The engine refuses hosted inference by its operation, before it looks for a tool.
  const operation =
    tool === "model.invoke_hosted" ? "external-inference" : (known?.operation ?? "none");
  const request: CapabilityRequest = { tool, operation, resource };
  const decision = evaluate(loaded, request, context);
  log?.append(request, context, decision);
  return { allow: decision.effect === "allow", reason: decision.reason.toLowerCase() };
}

/** The host's picture and the question have to be about the same principal and project. */
function mismatch(
  { policy }: LoadedPolicy,
  query: { principal: Principal; project: string; classification: string },
  context: TrustedContext,
): string | null {
  const name = Object.hasOwn(policy.profiles, context.profile)
    ? policy.profiles[context.profile]
    : undefined;
  if (name === undefined) return "unknown_profile";
  if (query.principal.id !== context.subject) return "principal_mismatch";
  if (query.principal.role !== policy.principals[name]?.role) return "role_mismatch";
  if (query.project !== context.project) return "cross_project";
  return null;
}

/** For the orchestrator. An exception in `facts` reaches it, and it treats that as a refusal. */
export function authorizeActions(
  options: AdapterOptions & {
    facts: (query: ActionQuery) => ActionFacts;
    nonces: BoundNonces;
  },
): (query: ActionQuery) => { allow: boolean; reason: string } {
  const { loaded, nonces } = options;
  const refuse = (reason: string) => ({ allow: false, reason });
  return (query) => {
    const facts = options.facts(query);
    const once: NonceStore = {
      consume: (nonce) =>
        facts.decisionDigest !== undefined &&
        nonces.bind(
          nonce,
          // A promotion is asked about per path. Each of the others is one question.
          JSON.stringify([
            query.action,
            query.action === "repo.promote" ? (query.task?.id ?? null) : query.resource,
            facts.decisionDigest,
          ]),
        ),
    };
    const context: TrustedContext = { ...facts.context, nonces: once };
    const problem = mismatch(loaded, query, context);
    if (problem !== null) return refuse(problem);
    if (query.policyVersion !== loaded.policy.version) return refuse("policy_version");

    const [, kind, name] = /^(task|path|gate|branch):(.+)$/s.exec(query.resource) ?? [];
    if (kind === undefined || name === undefined) return refuse("unknown_resource");
    const resource = {
      type: "task",
      project: query.project,
      id: query.resource,
      classification: query.classification,
    };
    const decision = Object.hasOwn(DECISIONS, query.action) ? DECISIONS[query.action] : undefined;
    if (kind === "path" && safeRelativePath(name.replace(/\/$/, "")) === null)
      return refuse("path_invalid");
    if (decision) {
      if (!decision.on.includes(kind)) return refuse("unknown_resource");
      if (query.target === null) return refuse("target_missing");
      if (decision.type === "patch" && facts.evidenceResolved !== true)
        return refuse("evidence_unresolved");
      return ask(
        options,
        decision.tool,
        { ...resource, type: decision.type, digest: query.target },
        context,
      );
    }
    if (query.action === "task.lease" && kind === "task") {
      // The question names an epoch when a lease is renewed.
      const { lease, currentLeaseEpoch, now } = context;
      if (
        query.leaseEpoch !== null &&
        !(
          lease?.epoch === query.leaseEpoch &&
          lease.epoch === currentLeaseEpoch &&
          lease.project === query.project &&
          lease.expiresAt > now
        )
      )
        return refuse("lease_stale");
      return ask(options, "task.lease", resource, context);
    }
    if (query.action !== "repo.write" || kind !== "path") return refuse("unknown_action");
    // A file outside the open paths needs an approval of its exact content, which
    // does not exist yet when the lease is asked for. Such a change cannot go this way.
    if (!isOpenScope(loaded.policy, name)) return refuse("protected_path");
    if (query.leaseEpoch !== null) {
      if (context.lease?.epoch !== query.leaseEpoch) return refuse("lease_stale");
      return ask(options, "repo.write", { ...resource, type: "model-repo", path: name }, context);
    }
    // Only a submitted patch has a target, and a patch is submitted under a lease.
    if (query.target !== null) return refuse("lease_stale");
    // No lease exists yet. The files themselves are asked about when the work is submitted.
    return ask(
      options,
      "repo.write",
      { ...resource, type: "model-repo", path: name.replace(/\/$/, "/scope.ts") },
      {
        ...context,
        lease: {
          project: context.project,
          paths: [name.replace(/\/$/, "")],
          epoch: 0,
          expiresAt: context.now + 1,
        },
        currentLeaseEpoch: 0,
      },
    );
  };
}

/** For the gateway. One per task: it answers for that task's principal and purpose only. */
export function authorizeModels(
  options: AdapterOptions & {
    purpose: string;
    context: () => TrustedContext;
    /** The policy tool behind each tool of the gateway, such as `read_file: "repo.read"`. */
    tools?: Readonly<Record<string, string>>;
  },
): (query: ModelQuery) => { allow: boolean; reason: string; policyVersion: string } {
  const { loaded } = options;
  const { policy } = loaded;
  return (query) => {
    const answer = (allow: boolean, reason: string) => ({
      allow,
      reason,
      policyVersion: policy.version,
    });
    try {
      const context = options.context();
      const problem = mismatch(loaded, query, context);
      if (problem !== null) return answer(false, problem);
      if (query.purpose !== options.purpose) return answer(false, "purpose_mismatch");
      const isTool = query.operation === "tool.propose";
      const prefix = isTool ? "tool:" : "model:";
      if (
        !query.resource.startsWith(prefix) ||
        !["model.invoke", "model.invoke_hosted", "tool.propose"].includes(query.operation)
      )
        return answer(false, "unknown_resource");
      // A tool that the principal may never use is not worth proposing.
      const name = query.resource.slice(prefix.length);
      const names = options.tools ?? {};
      const tool = Object.hasOwn(names, name) ? (names[name] ?? "") : name;
      const principal = policy.principals[policy.profiles[context.profile] ?? ""];
      if (isTool && !principal?.allow.some((rule) => rule.tools.includes(tool)))
        return answer(false, "not_granted");
      const { allow, reason } = ask(
        options,
        query.operation,
        {
          type: isTool ? "tool-call" : "model",
          project: query.project,
          id: query.resource,
          classification: query.classification,
        },
        context,
      );
      return answer(allow, reason);
    } catch {
      return answer(false, "policy_error");
    }
  };
}
