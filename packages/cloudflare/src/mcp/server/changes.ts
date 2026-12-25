import {
  ConnectorError,
  type Context,
  fail,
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
  type JsonObject,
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
import {
  type ChangeHost,
  FIELDS,
  leaves,
  nameIn,
  NOTES,
  pathIn,
  planData,
  planOf,
  releaseOf,
  renamed,
  Room,
  shown,
  stateOf,
  stateRefFor,
  VALUE,
} from "./plan-view.ts";
import { tighten } from "./signals.ts";

/**
 * What `configure_resource` may plan. Uploads and rollbacks have tools of their own. Creating or
 * deleting a Worker, database, bucket, namespace or queue has none, so a grant for this one never
 * covers that, whatever the host registers. It does make records, routes, domains and consumers.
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

/** The schema of a kind, with the names that a tool gives its fields. */
function wordsOf(kind: string): Schema {
  const { properties, required, ...rest } = tighten(kindOf(kind).spec) as {
    properties: Record<string, Schema>;
    required: string[];
  };
  const names = renamed(kind, Object.fromEntries(required.map((key) => [key, key])), "tool");
  return {
    ...rest,
    required: Object.keys(names),
    properties: renamed(kind, properties, "tool"),
  };
}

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
        oneOf: CONFIGURABLE.map((kind) => object({ kind: { const: kind }, to: wordsOf(kind) })),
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

type Input = Readonly<Record<string, string>>;
type Show = (stored: StoredPlan) => Promise<unknown>;
type Run = (
  ...[planner, context, input, room, show]: [ChangePlanner, Context, Input, Room, Show]
) => Promise<unknown>;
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
  async (planner, context, input, _, show) => {
    const { kind, name, spec } = ask(input);
    const stored = await planner.plan(context, {
      ...{ changeKind: kind, target: refer(context, kind, name, input["scopeAlias"]) },
      ...{ desiredSpec: spec, baselineRef: stateOf(input["baselineRef"] ?? "") },
      findingRef: input["findingRef"] ?? null,
    });
    return show(stored);
  };

/** One adapter for each of these tools. The planner checks grants, policy and state itself. */
export function changeAdapters(host: ChangeHost): (toolId: string) => Adapter | undefined {
  const runs: Readonly<Record<string, Run>> = {
    get_change_baseline: async (planner, context, input, room) => {
      const { changeKind = "", resourceAlias, scopeAlias } = input;
      const at = refer(context, changeKind, resourceAlias, scopeAlias);
      const { state, baselineRef } = await planner.baseline(context, changeKind, at);
      const fields = state === null ? [] : leaves(state, "").filter(([path]) => path !== "");
      return {
        ...{ baselineRef: stateRefFor(baselineRef), exists: state !== null },
        fields: room.rows(
          fields.map(([path, value]) => ({
            path: room.text(pathIn(changeKind, path), "state/fields"),
            value: room.text(shown(value), "state/values", nameIn(path)),
          })),
          "state/fields",
          (count, digest) => ({ path: "(more)", value: `${count} rows, ${digest}` }),
        ),
      };
    },
    configure_resource: planning((input) => {
      const { kind, to } = input["change"] as unknown as { kind: string; to: JsonObject };
      return { kind, name: input["resourceAlias"], spec: renamed(kind, to, "own") };
    }),
    deploy_worker: planning(({ workerAlias, artifactRef = "", trafficPercent = 0 }) => ({
      ...{ kind: "worker.deploy", name: workerAlias },
      spec: { releaseRef: releaseOf(artifactRef), trafficPercent },
    })),
    rollback_worker: planning(({ workerAlias, knownVersionAlias = "" }) => ({
      ...{ kind: "worker.rollback", name: workerAlias, spec: { knownVersionAlias } },
    })),
    plan_recovery: async (planner, context, { planRef = "" }, _, show) =>
      show(await planner.planRecovery(context, planOf(planRef))),
    get_change_plan: async (_, context, { planRef = "" }, __, show) => {
      const stored = host.journal.load(context.projectKey, planOf(planRef));
      if (stored?.plan.environment !== context.environment)
        throw new ConnectorError("not_found", "no such plan");
      return show(stored);
    },
  };

  return (toolId) => {
    const run = Object.hasOwn(runs, toolId) ? runs[toolId] : undefined;
    if (!run) return undefined;
    return async ({ context, input, tool }, signal): Promise<Outcome<unknown>> => {
      let requests = 0;
      const room = new Room(host.evidenceClass);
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
        const data = await run(planner, context, input as Input, room, (stored) =>
          planData(host, planner, context, stored, room),
        );
        const missing = [...room.missing].sort();
        if (missing.length === 0) return succeed(data, provenance([]));
        return partial(data, provenance(missing), "left_out");
      } catch (error) {
        return fail(error, provenance(["result"]));
      }
    };
  };
}
