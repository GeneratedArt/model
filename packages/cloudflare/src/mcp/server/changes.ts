import type { Sha256 } from "@generatedart/contracts";
import {
  ConnectorError,
  type Context,
  fail,
  type Json,
  type OperationCall,
  type Outcome,
  partial,
  type Provenance,
  type ResourceRef,
  RISKS,
  type Schema,
  succeed,
} from "../../core/contracts/index.ts";
import { networkKinds } from "../../change/network/index.ts";
import {
  type ChangeKind,
  ChangePlanner,
  type Difference,
  type JsonObject,
  type PlannerPorts,
  type StoredPlan,
} from "../../change/planner/index.ts";
import { storageKinds } from "../../change/storage/index.ts";
import { workerKinds } from "../../change/workers/index.ts";
import {
  alias,
  digest,
  flag,
  instant,
  list,
  object,
  oneOf,
  orNull,
  ref,
  text,
} from "../registry/catalogue/build.ts";
import type { Adapter, ToolDescriptor } from "../registry/index.ts";
import { tighten } from "./signals.ts";

/**
 * What `configure_resource` may plan. Uploads and rollbacks have tools of their own. Creating and
 * deleting have none, so a grant for this one never covers them, whatever the host registers.
 */
export const CONFIGURABLE = [
  ...["worker.configure", "worker.route", "worker.domain", "dns.record", "zone.setting"],
  ...["waf.rule", "access.policy", "api.configuration", "queue.configure", "queue.consumer"],
  ...["r2.public_access", "r2.lifecycle", "d1.configure"],
];
const PLANNED = ["worker.deploy", "worker.rollback", ...CONFIGURABLE];

/** The kinds only for their schemas, which do not depend on a policy, a store or a grant. */
const nothing = { records: [], targets: [], routes: [], domains: [], audiences: [], wafRules: [] };
const unused = () => {
  throw new ConnectorError("internal_error", "only the schemas are used");
};
const KINDS: ReadonlyMap<string, ChangeKind> = new Map(
  [
    ...workerKinds({ store: { get: unused }, health: unused }),
    ...networkKinds({ salt: "-".repeat(32), ...nothing }),
    ...storageKinds([]),
  ]
    .filter(({ kind }) => PLANNED.includes(kind))
    .map((kind) => [kind.kind, kind]),
);
function kindOf(name: string): ChangeKind {
  const kind = KINDS.get(name);
  if (kind === undefined)
    throw new ConnectorError("invalid_request", "there is no tool for this change");
  return kind;
}

const VALUE = 200;
const FIELDS = 100;
const NOTES = 20;
const field = { path: text(VALUE), before: text(VALUE), after: text(VALUE) };
const risk = oneOf(...RISKS);
const PLAN = object({
  ...{ planRef: ref, planDigest: digest, state: text(40), risk, expiresAt: instant },
  steps: list(
    object({
      ...{ step: text(61), change: text(VALUE), risk, effect: text(20) },
      ...{ differences: list(object(field), FIELDS), recovery: orNull(text(VALUE)) },
    }),
    20,
  ),
  affects: list(alias, 50),
  notes: list(text(VALUE), NOTES),
  recoveryLimits: list(text(VALUE), NOTES),
});
const target = { resourceAlias: alias, scopeAlias: alias };

const TOOLS: Readonly<Record<string, { readonly input: Schema; readonly output: Schema }>> = {
  get_change_baseline: {
    input: object({ ...target, changeKind: oneOf(...PLANNED) }),
    output: object({
      ...{ baselineRef: ref, exists: flag },
      fields: list(object({ path: text(VALUE), value: text(VALUE) }), FIELDS),
    }),
  },
  configure_resource: {
    input: object({
      ...{ ...target, baselineRef: ref, "findingRef?": ref },
      change: {
        oneOf: CONFIGURABLE.map((kind) =>
          object({ kind: { const: kind }, to: tighten(kindOf(kind).spec) as Schema }),
        ),
      },
    }),
    output: PLAN,
  },
  deploy_worker: {
    input: object({
      ...{ workerAlias: alias, scopeAlias: alias, artifactRef: ref, baselineRef: ref },
      trafficPercent: { type: "integer", minimum: 0, maximum: 100 },
    }),
    output: PLAN,
  },
  rollback_worker: {
    input: object({
      ...{ workerAlias: alias, scopeAlias: alias, knownVersionAlias: alias, baselineRef: ref },
    }),
    output: PLAN,
  },
  plan_recovery: { input: object({ planRef: ref }), output: PLAN },
  get_change_plan: { input: object({ planRef: ref }), output: PLAN },
};
export const CHANGE_TOOL_IDS = Object.keys(TOOLS);

/** The catalogue with these tools as they are. Risk, scope and approval stay as they were. */
export function withChanges(catalogue: readonly ToolDescriptor[]): ToolDescriptor[] {
  const missing = CHANGE_TOOL_IDS.filter((id) => !catalogue.some((tool) => tool.id === id));
  if (missing.length > 0) throw new TypeError(`${missing.join()} is not in the catalogue`);
  return catalogue.map((draft): ToolDescriptor => {
    const tool = Object.hasOwn(TOOLS, draft.id) ? TOOLS[draft.id] : undefined;
    if (!tool) return draft;
    const { input: inputSchema, output: outputSchema } = tool;
    return { ...draft, version: draft.version + 1, inputSchema, outputSchema };
  });
}

// The planner names plans and states by hexadecimal digits. In an answer these look like an ID of
// the provider, and the last check hides such IDs. So a tool uses the same bytes in other letters.
const encoded = (prefix: string, hex: string) =>
  `${prefix}_${Buffer.from(hex, "hex").toString("base64url")}`;
function decoded(prefix: string, length: number, value: string): string {
  const hex = Buffer.from(value.slice(prefix.length + 1), "base64url").toString("hex");
  if (hex.length !== length || encoded(prefix, hex) !== value)
    throw new ConnectorError("invalid_request", `not a reference to a ${prefix}`);
  return hex;
}
const ABSENT = "state_does-not-exist";
export const planRefFor = (planRef: string): string => encoded("plan", planRef.slice(4));
const planOf = (value: string) => `pln_${decoded("plan", 32, value)}`;
const stateRefFor = (state: Sha256 | null) =>
  state === null ? ABSENT : encoded("state", state.slice(7));
const stateOf = (value: string) =>
  value === ABSENT ? null : (`sha256:${decoded("state", 64, value)}` as const);
/** What a tool calls a release. Whoever registers one gives this to the agent. */
export const artifactRefFor = (releaseRef: Sha256): string =>
  encoded("release", releaseRef.slice(7));
const releaseOf = (value: string) => `sha256:${decoded("release", 64, value)}` as const;

/** What a host registers so that changes can be planned. Nothing here can carry one out. */
export type ChangeHost = Omit<PlannerPorts, "planMs">;

/** Cuts what is too long and remembers that it did. */
class Room {
  readonly missing = new Set<string>();
  evidenceClass: Provenance["evidenceClass"] = "synthetic";

  text(value: string, part: string): string {
    if (value.length <= VALUE) return value;
    this.missing.add(part);
    return `${value.slice(0, VALUE - 1)}…`;
  }
  list<T>(items: readonly T[], most: number, part: string): readonly T[] {
    if (items.length > most) this.missing.add(part);
    return items.slice(0, most);
  }
}

const shown = (value: Json) => (typeof value === "string" ? value : JSON.stringify(value));
const differenceOf = (room: Room, { path, before, after }: Difference) => ({
  path: room.text(path, "plan/paths"),
  before: room.text(shown(before), "plan/values"),
  after: room.text(shown(after), "plan/values"),
});
function planData({ plan, status }: StoredPlan, room: Room) {
  const notes = (all: readonly string[]) =>
    room.list(all, NOTES, "plan/notes").map((note) => room.text(note, "plan/notes"));
  if (plan.evidenceClass === "observed") room.evidenceClass = "observed";
  return {
    ...{ planRef: planRefFor(`pln_${plan.digest.slice(7, 39)}`), planDigest: plan.digest },
    ...{ state: status, risk: plan.risk, expiresAt: plan.expiresAt },
    steps: plan.steps.map((step) => ({
      ...{ step: step.id, change: room.text(step.summary, "plan/summaries"), risk: step.risk },
      effect: step.recoverability,
      differences: room
        .list(step.differences, FIELDS, "plan/differences")
        .map((one) => differenceOf(room, one)),
      recovery: step.recovery && room.text(step.recovery.summary, "plan/summaries"),
    })),
    affects: room.list([...new Set(plan.impact.affects.map((one) => one.alias))], 50, "affects"),
    notes: notes(plan.impact.notes),
    recoveryLimits: notes(plan.recoveryLimits),
  };
}

type Input = Readonly<Record<string, string>>;
type Run = (planner: ChangePlanner, context: Context, input: Input, room: Room) => Promise<unknown>;
interface Asked {
  readonly kind: string;
  readonly name: string | undefined;
  readonly spec: JsonObject;
}

const refer = (
  { environment }: Context,
  kind: string,
  name = "",
  scopeAlias = "",
): ResourceRef => ({ kind: kindOf(kind).targetKind, alias: name, scopeAlias, environment });
const planning =
  (ask: (input: Input) => Asked): Run =>
  async (planner, context, input, room) => {
    const { kind, name, spec } = ask(input);
    const stored = await planner.plan(context, {
      ...{ changeKind: kind, target: refer(context, kind, name, input["scopeAlias"]) },
      ...{ desiredSpec: spec, baselineRef: stateOf(input["baselineRef"] ?? "") },
      findingRef: input["findingRef"] ?? null,
    });
    return planData(stored, room);
  };

/** One adapter for each of these tools. The planner checks grants, policy and state itself. */
export function changeAdapters(host: ChangeHost): (toolId: string) => Adapter | undefined {
  const runs: Readonly<Record<string, Run>> = {
    get_change_baseline: async (planner, context, input, room) => {
      const { changeKind = "", resourceAlias, scopeAlias } = input;
      const at = refer(context, changeKind, resourceAlias, scopeAlias);
      const { state, baselineRef } = await planner.baseline(context, changeKind, at);
      const fields = room.list(Object.entries(state ?? {}), FIELDS, "state/fields");
      return {
        ...{ baselineRef: stateRefFor(baselineRef), exists: state !== null },
        fields: fields.map(([path, value]) => ({
          path: room.text(`/${path}`, "state/fields"),
          value: room.text(shown(value), "state/values"),
        })),
      };
    },
    configure_resource: planning((input) => {
      const { kind, to } = input["change"] as unknown as { kind: string; to: JsonObject };
      return { kind, name: input["resourceAlias"], spec: to };
    }),
    deploy_worker: planning(({ workerAlias, artifactRef = "", trafficPercent = 0 }) => ({
      ...{ kind: "worker.deploy", name: workerAlias },
      spec: { releaseRef: releaseOf(artifactRef), trafficPercent },
    })),
    rollback_worker: planning(({ workerAlias, knownVersionAlias = "" }) => ({
      ...{ kind: "worker.rollback", name: workerAlias, spec: { knownVersionAlias } },
    })),
    plan_recovery: async (planner, context, { planRef = "" }, room) =>
      planData(await planner.planRecovery(context, planOf(planRef)), room),
    get_change_plan: async (planner, context, { planRef = "" }, room) => {
      const stored = host.journal.load(context.projectKey, planOf(planRef));
      if (stored?.plan.environment !== context.environment)
        throw new ConnectorError("not_found", "no such plan");
      for (const step of stored.plan.steps) await planner.authorize(context, step.target);
      return planData(stored, room);
    },
  };

  return (toolId) => {
    const run = Object.hasOwn(runs, toolId) ? runs[toolId] : undefined;
    if (!run) return undefined;
    return async ({ context, input, tool }, signal): Promise<Outcome<unknown>> => {
      let requests = 0;
      const room = new Room();
      // The planner knows no signal, so each request of it gets the one of this call.
      const read = async <T>(asker: Context, call: OperationCall): Promise<Outcome<T>> => {
        if (signal.aborted) throw new ConnectorError("cancelled", "the call has ended");
        const outcome = await host.client.read<T>(asker, call, signal);
        requests += outcome.provenance.requests;
        if (outcome.provenance.evidenceClass === "observed") room.evidenceClass = "observed";
        return outcome;
      };
      const provenance = (missing: readonly string[]): Provenance => ({
        ...{ operationId: `tool.${toolId}`, operationVersion: tool.descriptor.version },
        ...{ manifestDigest: host.manifest.digest, evidenceClass: room.evidenceClass },
        observedAt: new Date(host.clock.now()).toISOString(),
        coverage: { complete: missing.length === 0, items: null, pages: null, missing },
        ...{ requests, providerRequestId: null },
      });
      try {
        const planner = new ChangePlanner({ ...host, client: { read } });
        const data = await run(planner, context, input as Input, room);
        const missing = [...room.missing].sort();
        if (missing.length === 0) return succeed(data, provenance([]));
        return partial(data, provenance(missing), "too_long");
      } catch (error) {
        return fail(error, provenance(["result"]));
      }
    };
  };
}
