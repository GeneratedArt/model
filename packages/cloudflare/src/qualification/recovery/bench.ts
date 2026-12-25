import { canonicalize } from "@generatedart/contracts";
import {
  approvalUse,
  type AttemptReceipt,
  ChangePlanner,
  type ExecutorPorts,
  PlanExecutor,
  PlanJournal,
  type StoredPlan,
} from "../../change/planner/index.ts";
import {
  type AliasDirectory,
  type ApprovalGate,
  type AuditSink,
  type Authorizer,
  type Clock,
  type Context,
  createContext,
  type CredentialBroker,
  HttpFailure,
  type HttpPort,
  type HttpRequest,
} from "../../core/contracts/index.ts";
import { FixtureApprovals, FixtureAudit } from "../../core/fixtures/index.ts";
import { MANIFEST } from "../../core/operations/index.ts";
import { CloudflareTransport } from "../../core/transport/index.ts";
import {
  connectorClock,
  type JsonObject,
  MockBroker,
  MockCloudflare,
  MockDirectory,
  MockHttpPort,
  type MockOptions,
} from "../mock/index.ts";
import { ARTIFACTS, type Drill, DRILLS, MIXED, RETIRE, type Raw } from "./kinds.ts";

export const sendRaw = async (mock: MockCloudflare, { method, path, body }: Raw): Promise<void> => {
  const response = await mock.send({
    ...{ operationId: "drill", method, path, query: {} },
    body,
    authorization: mock.authorization("alpha-owner"),
  });
  if (response.status !== 200) throw new Error(`a raw request got ${String(response.status)}`);
};

/** Fields that differ between two runs which did the same thing. */
const VOLATILE =
  /^(?:id|uuid|queue_id|version_id|bookmark|at|created_on|created_at|creation_date|modified_on)$/u;

/** True provider state without IDs and times, so that two worlds can be compared. */
export function truthOf(mock: MockCloudflare): string {
  const strip = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(strip);
    if (typeof value !== "object" || value === null) return value;
    const entries = Object.entries(value).filter(([key]) => !VOLATILE.test(key));
    return Object.fromEntries(entries.map(([key, one]) => [key, strip(one)]));
  };
  // A deployment is a log entry. What counts is which version serves now.
  const all = mock.store.snapshot();
  const databases = new Set(all.filter(({ kind }) => kind === "d1_database").map(({ key }) => key));
  // The history of a deleted database cannot be reached any more.
  const kept = all.filter(
    ({ kind, parent }) =>
      kind !== "worker_deployment" && (kind !== "d1_bookmark" || databases.has(parent)),
  );
  const workers = mock.store.listLatest("worker", "alpha", "").map(({ key }) => key);
  const shares = workers.flatMap((worker) => {
    const versions = mock.store.listLatest("worker_version", "alpha", worker);
    const serving = mock.store.listLatest("worker_deployment", "alpha", worker).at(-1);
    return ((serving?.document["versions"] ?? []) as readonly JsonObject[]).map((share) => {
      const found = versions.find(({ document }) => document["id"] === share["version_id"]);
      const number = String(Number(found?.document["number"]));
      return `${worker} ${number} at ${String(Number(share["percentage"]))}%`;
    });
  });
  // The parent by its name, because IDs differ: the same record in another zone is another thing.
  const names = new Map(
    all.flatMap(({ key, document }) => {
      const name = document["name"] ?? document["queue_name"] ?? document["title"];
      return typeof name === "string" ? [[key, name] as const] : [];
    }),
  );
  const lines = kept.map(({ kind, account, parent, document }) =>
    canonicalize([kind, account, names.get(parent) ?? parent, strip(document)]),
  );
  return [`serving ${shares.toSorted().join(", ")}`, ...lines.toSorted()].join("\n");
}

/**
 * Where a process dies. Everything it would do afterwards does not happen. `before_sign` is when
 * the activity log has the intent and nobody has a signed request yet.
 */
export type CrashPoint = "before_intent" | "before_sign" | "after_intent" | "after_commit";

export interface IdentityPorts {
  readonly directory: AliasDirectory;
  readonly authorizer: Authorizer;
  readonly approvals: ApprovalGate;
  readonly audit: AuditSink;
  readonly broker: CredentialBroker;
}

export type BuildExecutor = (
  ports: ExecutorPorts,
) => Pick<PlanExecutor, "execute" | "reconcile" | "receipt">;

/** One provider, one journal, and as many executors as the scenario needs. */
export class RecoveryBench {
  readonly mock: MockCloudflare;
  readonly journal = new PlanJournal(":memory:");
  readonly approvals = new FixtureApprovals();
  readonly audit = new FixtureAudit();
  readonly directory: MockDirectory;
  readonly clock: Clock;
  readonly #build: BuildExecutor;
  policyRevision = "policy-1";
  allowed = true;
  live = false;
  /** Runs when step `n` is about to start, after the previous one was verified. */
  onStep: (n: number) => unknown = () => undefined;
  /** Sees each change just before the provider does. */
  onSend: (request: HttpRequest) => void = () => undefined;
  #requests = 0;

  constructor(
    options: MockOptions = {},
    build: BuildExecutor = (ports) => new PlanExecutor(ports),
  ) {
    this.#build = build;
    this.mock = new MockCloudflare(options);
    this.clock = connectorClock(this.mock);
    this.directory = new MockDirectory(this.mock, "alpha", ["alpha-main"]);
  }

  context(fields: Partial<Context> = {}): Context {
    this.#requests += 1;
    return createContext({
      ...{ projectKey: "atlas", principalId: "agent:fixture", environment: "development" },
      requestId: `req_drill_${String(this.#requests).padStart(4, "0")}`,
      deadline: new Date(this.clock.now() + 60_000).toISOString(),
      ...fields,
    });
  }

  /** Who is asked about access. A test can put the real parts here. */
  protected identity(): IdentityPorts {
    const authorizer = {
      authorize: () =>
        Promise.resolve({
          ...{ allowed: this.allowed, reason: "drill", policyRevision: this.policyRevision },
          grantRevision: this.directory.revision,
        }),
    };
    const { directory, approvals, audit } = this;
    return {
      ...{ directory, authorizer, approvals, audit },
      broker: new MockBroker(this.mock, "alpha-owner"),
    };
  }

  /** A planner and an executor. With `crash`, their process dies at that point of step `n`. */
  start(crash?: { readonly point: CrashPoint; readonly step: number }) {
    let dead = false;
    let intents = 0;
    let verified = 0;
    const die = (): never => {
      dead = true;
      throw new Error("the process is gone");
    };
    const journal = new Proxy(this.journal, {
      get: (target, name) => {
        const member = Reflect.get(target, name, target) as unknown;
        if (typeof member !== "function") return member;
        return (...args: unknown[]): unknown => {
          if (dead) return die();
          const event = name === "append" ? (args[2] as { kind: string }) : null;
          if (event?.kind === "intent") {
            if (crash?.point === "before_intent" && crash.step === intents) return die();
            intents += 1;
          }
          const result = (member as (...all: unknown[]) => unknown).apply(target, args);
          if (event?.kind === "verified" || event?.kind === "approval") {
            this.onStep(verified);
            verified += 1;
          }
          return result;
        };
      },
    });
    const network = new MockHttpPort(this.mock);
    const http: HttpPort = {
      synthetic: !this.live,
      send: async (request, signal) => {
        if (dead) throw new HttpFailure(false);
        const isRead = request.method === "GET" || request.method === "HEAD";
        const point = !isRead && crash?.step === intents - 1 ? crash.point : null;
        if (point === "after_intent") return die();
        if (!isRead) this.onSend(request);
        const response = await network.send(request, signal);
        return point === "after_commit" ? die() : response;
      },
    };
    const { clock } = this;
    const { directory, authorizer, approvals, audit: log, broker } = this.identity();
    const audit = new Proxy(log, {
      get: (target, name) => {
        const member = Reflect.get(target, name, target) as unknown;
        if (typeof member !== "function") return member;
        return async (...args: unknown[]): Promise<unknown> => {
          if (dead) return die();
          const result = await (member as (...all: unknown[]) => unknown).apply(target, args);
          const isIntent = name === "append" && (args[0] as { kind: string }).kind === "intent";
          const isNow = crash?.point === "before_sign" && crash.step === intents - 1;
          return isIntent && isNow ? die() : result;
        };
      },
    });
    const client = new CloudflareTransport({
      ...{ manifest: MANIFEST, http, directory, authorizer, audit, clock },
      ...{ broker, random: this.mock.random },
    });
    const planner = new ChangePlanner({
      kinds: [...DRILLS, MIXED, RETIRE].map(({ kind }) => kind),
      ...{ client, directory, authorizer, manifest: MANIFEST, journal, clock },
    });
    const ports: ExecutorPorts = {
      ...{ planner, mutations: client, approvals, directory, journal, audit, clock },
      manifestDigest: MANIFEST.digest,
      artifacts: {
        get: (digest) => {
          const bytes = ARTIFACTS.get(digest);
          if (bytes === undefined) throw new Error("no such artifact");
          return bytes;
        },
      },
    };
    return { planner, executor: this.#build(ports) };
  }

  async plan({ kind, target, spec }: Drill): Promise<StoredPlan> {
    const { planner } = this.start();
    const { baselineRef } = await planner.baseline(this.context(), kind.kind, target);
    return planner.plan(this.context(), {
      ...{ changeKind: kind.kind, target, desiredSpec: spec, baselineRef, findingRef: null },
    });
  }

  /** Stands for the person who approves exactly this plan. */
  approve({ ref, plan }: StoredPlan) {
    const approvalRef = `apr_${ref}`;
    this.approvals.allow(approvalUse(plan, approvalRef));
    return { planRef: ref, approvalRef };
  }

  run(stored: StoredPlan, crash?: Parameters<RecoveryBench["start"]>[0]): Promise<AttemptReceipt> {
    return this.start(crash).executor.execute(this.context(), this.approve(stored));
  }

  reconcile(ref: string): Promise<AttemptReceipt> {
    return this.start().executor.reconcile(this.context(), ref);
  }

  recovery(ref: string): Promise<StoredPlan> {
    return this.start().planner.planRecovery(this.context(), ref);
  }

  /** Changes sent since the start, whether they took effect or not. */
  get sent(): readonly string[] {
    return this.mock.recorder.requests
      .filter(({ mutation, claimedOperation }) => mutation && claimedOperation !== "drill")
      .map(({ operation }) => operation ?? "");
  }
}

/** What the provider must look like after the first `count` steps, worked out without a plan. */
export async function referenceTruth(
  drill: Drill,
  count: number,
  options: { readonly inertOnly?: boolean; readonly foreignAt?: number | null } = {},
): Promise<string> {
  const mock = new MockCloudflare();
  for (const [index, step] of drill.steps.entries()) {
    if (options.foreignAt === index) await sendRaw(mock, step.foreign(mock));
    if (index < count && (options.inertOnly !== true || step.inert === true)) {
      await sendRaw(mock, step.raw(mock));
    }
  }
  return truthOf(mock);
}
