import { structuredDigest } from "@generatedart/contracts";
import { FOREIGN } from "../../change/planner/index.ts";
import {
  type Clock,
  ConnectorError,
  type Context,
  type CursorSealer,
  fail,
  type Outcome,
  partial,
  type Provenance,
  refKey,
  type ResourceKind,
  type ResourceRef,
  type Schema,
  succeed,
  type GrantDirectory,
  type Authorizer,
} from "../../core/contracts/index.ts";
import {
  evaluate,
  EVALUATE,
  expire,
  type Finding,
  FindingsService,
  INSPECT,
  MAX_AGE_MS,
  NOT_GRANTED,
  type FindingsStore,
  type Observed,
  parseSnapshot,
  type Report,
  type RuleCoverage,
  type RuleSet,
  saysTheSame,
  SEVERITIES,
  type Severity,
  type Value,
  type Values,
} from "../../findings/engine/index.ts";
import { propose, type Proposal } from "../../findings/remediation/index.ts";
import { RULES, type SecurityProfile } from "../../findings/rules/index.ts";
import {
  alias,
  count,
  digest,
  instant,
  list,
  object,
  oneOf,
  orNull,
  page,
  ref,
  text,
} from "../registry/catalogue/build.ts";
import type { Adapter, ToolDescriptor } from "../registry/index.ts";
import { CHANGE_SCHEMA, CONFIGURABLE } from "./changes.ts";
import { findingOf, findingRefFor, Room, shown, VALUE } from "./plan-view.ts";

/** Stored evidence and findings of the host. Everything it gives is checked by #84. */
export interface FindingsSource extends FindingsStore<SecurityProfile> {
  /** The newest snapshot and the profile in force, for a call that names none. */
  current(context: Context): { readonly snapshot: string; readonly profile: string } | null;
  /** The last report that the stored findings were carried on with. Null if there was none. */
  report(context: Context): Report | null;
}
export interface FindingsHost {
  readonly store: FindingsSource;
  readonly rules?: RuleSet<SecurityProfile>;
  readonly directory: GrantDirectory;
  readonly authorizer: Authorizer;
  readonly clock: Clock;
  readonly cursors: CursorSealer;
  /** The kinds of change that this host can plan. */
  readonly changeKinds: readonly string[];
  readonly evidenceClass: Provenance["evidenceClass"];
}

const MOST = 100;
const FIELDS = 50;
const severity = oneOf(...SEVERITIES);
const word = text(VALUE);
const values = list(object({ name: word, value: word }), FIELDS);
const common = {
  ...{ findingRef: ref, rule: text(80), ruleVersion: count, condition: word },
  ...{ resourceKind: text(40), resourceAlias: alias, scopeAlias: alias },
  ...{ severity, confidence: oneOf("high", "medium"), why: word },
  ...{ actual: values, expected: values, moreItems: count },
  evidence: list(object({ section: text(40), observedAt: instant }), 12),
};
const REPORT = object({
  ...{ ruleSetVersion: digest, snapshotDigest: digest, profileDigest: digest },
  ...{ evaluatedAt: instant, observedFrom: orNull(instant) },
  findings: list(
    object({ ...common, result: oneOf("fail", "unknown"), acceptedUntil: orNull(instant) }),
    MOST,
  ),
  coverage: list(
    object({
      ...{ rule: text(80), scopeAlias: orNull(alias), state: oneOf("complete", "partial", "none") },
      ...{ missing: list(word, 12), observedFrom: orNull(instant) },
    }),
    MOST,
  ),
});
const evidence = { "snapshotDigest?": digest, "profileDigest?": digest };
const lines = list(word, 20);

const TOOLS: Readonly<Record<string, { readonly input: Schema; readonly output: Schema }>> = {
  inspect_security_findings: {
    input: object({
      ...{ scopeAlias: alias, "severity?": severity },
      ...{ "limit?": page.limit, "cursor?": page.cursor },
    }),
    output: object({
      ...{ evaluatedAt: orNull(instant), observedFrom: orNull(instant) },
      findings: list(
        object({
          ...{ ...common, status: oneOf("open", "unknown", "accepted", "resolved") },
          ...{ firstSeenAt: instant, lastSeenAt: instant, acceptedUntil: orNull(instant) },
        }),
        MOST,
      ),
    }),
  },
  evaluate_security_snapshot: {
    input: object({ scopeAlias: alias, ...evidence, ruleSetVersion: digest }),
    output: REPORT,
  },
  audit_security_configuration: {
    input: object({ scopeAlias: alias, ...evidence }),
    output: REPORT,
  },
  create_remediation_plan: {
    input: object({ scopeAlias: alias, findingRef: ref, ...evidence }),
    output: object({
      ...{ findingRef: ref, snapshotDigest: digest, profileDigest: digest, observedAt: instant },
      ...{ resourceKind: text(40), resourceAlias: alias, scopeAlias: alias },
      ...{ by: oneOf("change", "repository", "person", "none"), risk: text(40) },
      ...{ actual: values, expected: values, moreItems: count },
      ...{ summary: word, steps: lines, alternatives: lines, affects: lines, rollback: word },
      ...{ change: orNull(CHANGE_SCHEMA), unsupportedChange: orNull(word) },
      audience: oneOf("private"),
    }),
  },
};
export const FINDING_TOOL_IDS = Object.keys(TOOLS);

/** The catalogue with these tools as they are. Risk, scope and approval stay as they were. */
export function withFindings(catalogue: readonly ToolDescriptor[]): ToolDescriptor[] {
  const missing = FINDING_TOOL_IDS.filter((id) => !catalogue.some((tool) => tool.id === id));
  if (missing.length > 0) throw new TypeError(`${missing.join()} is not in the catalogue`);
  return catalogue.map((draft): ToolDescriptor => {
    const tool = Object.hasOwn(TOOLS, draft.id) ? TOOLS[draft.id] : undefined;
    if (!tool) return draft;
    const { input: inputSchema, output: outputSchema } = tool;
    return { ...draft, version: draft.version + 1, inputSchema, outputSchema };
  });
}

interface Input {
  readonly scopeAlias: string;
  readonly severity?: Severity;
  readonly limit?: number;
  readonly cursor?: string;
  readonly findingRef?: string;
  readonly snapshotDigest?: string;
  readonly profileDigest?: string;
  readonly ruleSetVersion?: string;
}

/** What a kind of binding points at. The target of any other kind is not shown. */
const BOUND: Readonly<Record<string, ResourceKind>> = {
  ...{ d1: "d1_database", kv_namespace: "kv_namespace", r2_bucket: "r2_bucket", queue: "queue" },
  ...{ durable_object_namespace: "durable_object_namespace", service: "worker" },
  ...{ vectorize: "vectorize_index", workflow: "workflow" },
};
type Shown = Pick<Observed, "resource" | "scopeAlias" | "actual">;
/** The kind of another resource that a value names. Null if it names none. */
function namedKind({ resource, actual }: Shown, name: string): ResourceKind | "unknown" | null {
  if (name === "app") return "access_app";
  if (name === "ruleset") return "ruleset";
  // The target of a DNS record is an approved origin and not a resource.
  if (name !== "target" || resource.kind !== "worker") return null;
  const kind = String(actual["kind"]);
  return (Object.hasOwn(BOUND, kind) ? BOUND[kind] : undefined) ?? "unknown";
}

/**
 * What the grant names at one moment. Asking for each finding would read the grant each time. So
 * one of these is for work without a pause, and after a pause there is a new one.
 */
class Held {
  readonly #kinds = new Map<ResourceKind, ReadonlySet<string>>();
  readonly #granted: (kind: ResourceKind) => readonly ResourceRef[];
  constructor(directory: GrantDirectory, context: Context) {
    this.#granted = (kind) => directory.granted(context, kind, null);
  }
  has(ref: ResourceRef): boolean {
    const known = this.#kinds.get(ref.kind) ?? new Set(this.#granted(ref.kind).map(refKey));
    this.#kinds.set(ref.kind, known);
    return known.has(refKey(ref));
  }
}

/** What one caller may be shown of a finding. */
class View {
  readonly room: Room;
  readonly #held: Held;
  constructor(room: Room, held: Held) {
    this.room = room;
    this.#held = held;
  }

  pairs(one: Shown, all: Values) {
    const { room } = this;
    return room.list(Object.entries(all), FIELDS, "finding/values").map(([name, value]) => ({
      name: room.text(name, "finding/values"),
      value: this.#isHidden(one, name, value)
        ? this.#hide()
        : room.text(shown(value), "finding/values", name),
    }));
  }
  described(one: Omit<Observed, "result">) {
    const { room } = this;
    return {
      ...{ findingRef: findingRefFor(one.findingRef), rule: one.rule.id },
      ...{
        ruleVersion: one.rule.version,
        condition: room.text(one.condition, "finding/condition"),
      },
      ...{ resourceKind: one.resource.kind, resourceAlias: one.resource.alias },
      ...{ scopeAlias: one.scopeAlias, severity: one.severity, confidence: one.confidence },
      why: room.text(one.why, "finding/why"),
      ...{ actual: this.pairs(one, one.actual), expected: this.pairs(one, one.expected) },
      moreItems: one.others.length,
      evidence: room
        .list(one.evidence, 12, "finding/evidence")
        .map(({ section, observedAt }) => ({ section, observedAt })),
    };
  }

  #isHidden(one: Shown, name: string, value: Value): boolean {
    const kind = namedKind(one, name);
    if (kind === null || typeof value !== "string" || value === NOT_GRANTED) return false;
    const { scopeAlias, resource } = one;
    const { environment } = resource;
    return kind === "unknown" || !this.#held.has({ kind, alias: value, scopeAlias, environment });
  }
  #hide(): string {
    this.room.missing.add("finding/names");
    return FOREIGN;
  }
}

const listed = (view: View, one: Finding) => ({
  ...{ ...view.described(one), status: one.status },
  ...{ firstSeenAt: one.firstSeenAt, lastSeenAt: one.lastSeenAt },
  acceptedUntil: one.status === "accepted" ? (one.disposition?.expiresAt ?? null) : null,
});

const RESULTS = ["fail", "unknown"];
/** The worst come first, so that a long report loses its least important end. */
const worstFirst = (a: Observed, b: Observed) =>
  RESULTS.indexOf(a.result) - RESULTS.indexOf(b.result) ||
  SEVERITIES.indexOf(b.severity) - SEVERITIES.indexOf(a.severity) ||
  (a.findingRef < b.findingRef ? -1 : 1);

/** `known` are the stored findings, which know what somebody has accepted. */
function reported(view: View, report: Report, known: readonly Finding[]) {
  const { ruleSetVersion, snapshotDigest, profileDigest, evaluatedAt } = report;
  const { room } = view;
  // An acceptance is for what was there then, and for nothing else.
  const acceptedUntil = (one: Observed) => {
    const found = known.find((k) => k.findingRef === one.findingRef && k.status === "accepted");
    const isSame = found !== undefined && saysTheSame({ ...found, result: "fail" }, one);
    return isSame ? (found.disposition?.expiresAt ?? null) : null;
  };
  return {
    ...{ ruleSetVersion, snapshotDigest, profileDigest, evaluatedAt },
    observedFrom: oldest(report.coverage),
    findings: room
      .list(report.findings.toSorted(worstFirst), MOST, "report/findings")
      .map((one) => ({
        ...{ ...view.described(one), result: one.result, acceptedUntil: acceptedUntil(one) },
      })),
    coverage: room
      .list(report.coverage, MOST, "report/coverage")
      .map(({ ruleId, scopeAlias, state, missing, observedFrom }) => ({
        ...{ rule: ruleId, scopeAlias, state, observedFrom },
        missing: room.list(missing, 12, "report/coverage").map(asPart),
      })),
  };
}
/** The oldest reading behind these rows, so that nothing looks newer than it is. */
const oldest = (coverage: readonly RuleCoverage[]): string | null =>
  coverage.flatMap(({ observedFrom }) => observedFrom ?? []).sort()[0] ?? null;

function proposed(view: View, proposal: Proposal) {
  const { intent, target, baseline, finding, scopeAlias, actual } = proposal;
  const { room } = view;
  const say = (line: string) => room.text(line, "proposal/text");
  const all = (some: readonly string[]) => room.list(some, 20, "proposal/text").map(say);
  const one = { resource: target, scopeAlias, actual };
  // Somebody else chose the name of a package. In quotes nobody takes it for our words.
  const name = actual["package"];
  const summary =
    typeof name === "string"
      ? proposal.summary.replace(` ${name} `, () => ` ${JSON.stringify(name)} `)
      : proposal.summary;
  return {
    ...{ findingRef: findingRefFor(finding.findingRef), snapshotDigest: baseline.snapshotDigest },
    ...{ profileDigest: proposal.profileDigest, observedAt: baseline.observedAt },
    ...{ resourceKind: target.kind, resourceAlias: target.alias, scopeAlias },
    ...{ by: proposal.by, risk: proposal.risk, moreItems: proposal.others.length },
    ...{ actual: view.pairs(one, actual), expected: view.pairs(one, proposal.expected) },
    ...{ summary: say(summary), steps: all(proposal.steps) },
    ...{ alternatives: all(proposal.alternatives), affects: all(proposal.affects) },
    rollback: say(proposal.rollback),
    change: intent && { kind: intent.changeKind, to: intent.desiredSpec },
    ...{ unsupportedChange: proposal.unsupportedChange, audience: "private" },
  };
}

/** The registry lets only names pass, so a gap such as `a rule: dns: stale` becomes one. */
const asPart = (part: string): string => {
  const [first = "", ...rest] = part.replaceAll(" ", "_").replace(/:_/g, ": ").split(": ");
  return rest.length === 0 ? first : `${first}: ${rest.join("/")}`;
};

/** Something was left out. How much is not said. */
const HIDDEN = "resources: not_granted";
type Result =
  | { readonly outcome: Outcome<unknown> }
  | {
      readonly outcome: Outcome<unknown>;
      readonly data: unknown;
      readonly items: number;
      readonly missing: readonly string[];
    };

/** One adapter for each of these tools. They read what is stored and send nothing. */
export function findingAdapters(host: FindingsHost): (toolId: string) => Adapter | undefined {
  const { store, directory, clock } = host;
  const rules = host.rules ?? RULES;
  const kinds = new Set(host.changeKinds.filter((kind) => CONFIGURABLE.includes(kind)));
  const kindOf = new Map(rules.rules.map(({ id, scope }) => [id, scope]));

  const heldBy = (context: Context) => new Held(directory, context);
  /** For the engine, which only asks whether there is a target. It pauses before and after. */
  const lookup = (context: Context) => {
    const held = heldBy(context);
    const target = { pathIds: {}, grantRevision: "" };
    return {
      resolve: (_: Context, one: ResourceRef) => (held.has(one) ? target : null),
      aliasOf: () => null,
    };
  };
  const isIn = (scope: ResourceRef, ruleId: string, alias: string | null) =>
    (kindOf.get(ruleId) ?? scope.kind) === scope.kind && (alias === null || alias === scope.alias);
  /** The stored findings of a scope that the caller may see, and whether there are others. */
  const stored = (context: Context, held: Held, scope: ResourceRef) => {
    const { projectKey, environment } = context;
    const all = store
      .findings(context)
      .filter((one) => one.projectKey === projectKey && one.environment === environment)
      .filter((one) => isIn(scope, one.rule.id, one.scopeAlias));
    // The engine shows whatever lies in a granted zone or account. An agent sees only what the
    // other tools show it too: resources that the grant names.
    const findings = all
      .filter((one) => held.has(one.resource))
      .map((one) => expire(one, clock.now(), "time"));
    return { findings, isHidden: findings.length !== all.length };
  };
  /** The part of a report about one scope, and everything that nobody looked at there. */
  const partOf = (held: Held, scope: ResourceRef, report: Report) => {
    const all = report.findings.filter((one) => isIn(scope, one.rule.id, one.scopeAlias));
    const findings = all.filter((one) => held.has(one.resource));
    const coverage = report.coverage.filter((one) => isIn(scope, one.ruleId, one.scopeAlias));
    const covered = new Set(coverage.map(({ ruleId }) => ruleId));
    const missing = coverage.flatMap(({ ruleId, missing: gaps }) =>
      gaps.map((gap) => `${ruleId}: ${gap}`),
    );
    // No row means that nobody asked. That is not the same as nothing found.
    if ([...kindOf].some(([id, kind]) => kind === scope.kind && !covered.has(id)))
      missing.push("scope: not_checked");
    if (findings.length !== all.length) missing.push(HIDDEN);
    return { report: { ...report, findings, coverage }, missing };
  };
  /** What the last evaluation behind the stored findings did not see. */
  const lastReport = (context: Context, held: Held, scope: ResourceRef) => {
    const none = { evaluatedAt: null, observedFrom: null };
    const last = store.report(context);
    if (last === null) return { ...none, missing: ["evaluation: none"] };
    const { digest: own, ...content } = last;
    const isOurs =
      last.projectKey === context.projectKey &&
      last.environment === context.environment &&
      structuredDigest("cloudflare-security-report/v1", content) === own;
    if (!isOurs) return { ...none, missing: ["evaluation: not_usable"] };
    const { report, missing } = partOf(held, scope, last);
    const observedFrom = oldest(report.coverage);
    // A fresh evaluation of old readings is old too.
    const ages = [last.evaluatedAt, observedFrom ?? last.evaluatedAt].map(
      (at) => clock.now() - Date.parse(at),
    );
    if (ages.some((age) => age < 0 || age > MAX_AGE_MS)) missing.push("evaluation: stale");
    const now = store.current(context);
    if (last.snapshotDigest !== now?.snapshot || last.profileDigest !== now.profile)
      missing.push("evaluation: not_current");
    // The list has to hold whatever the report found, also what was resolved since then. An entry
    // from before a failure was found again was not carried on.
    const entries = new Map(
      stored(context, held, scope).findings.map((one) => [one.findingRef, one]),
    );
    const isCarried = ({ findingRef, result }: Observed) => {
      const entry = entries.get(findingRef);
      if (entry === undefined) return false;
      // A doubt does not renew the entry of a known problem. One that was resolved is known no more.
      const isKnown = entry.status === "open" || entry.status === "accepted";
      return (result === "unknown" && isKnown) || entry.lastSeenAt >= last.evaluatedAt;
    };
    if (!report.findings.every(isCarried)) missing.push("findings: incomplete");
    if (last.ruleSetVersion !== rules.version) missing.push("evaluation: other_rules");
    return { evaluatedAt: last.evaluatedAt, observedFrom, missing };
  };

  /** The zone or the account of this name. Without a grant for either, policy refuses the zone. */
  const scopeOf = (context: Context, name: string): ResourceRef => {
    const { environment } = context;
    const [zone, account] = (["zone", "account"] as const).map((kind) => ({
      ...{ kind, alias: name, scopeAlias: name, environment },
    })) as [ResourceRef, ResourceRef];
    return directory.resolve(context, account) === null ? zone : account;
  };
  const evaluated = async (context: Context, scope: ResourceRef, input: Input) => {
    const { snapshotDigest: snapshot, profileDigest: profile } = input;
    const now = store.current(context);
    const refs = { snapshot: snapshot ?? now?.snapshot, profile: profile ?? now?.profile };
    if (refs.snapshot === undefined || refs.profile === undefined)
      throw new ConnectorError("not_found", "no_evidence");
    // What the engine read is kept, so that nothing is read twice.
    const read: { snapshot: unknown; profile: SecurityProfile | null } = {
      ...{ snapshot: null, profile: null },
    };
    const service = new FindingsService({
      ...{ ...host, rules, directory: lookup(context) },
      store: {
        snapshot: (from, ref) => (read.snapshot = store.snapshot(from, ref)),
        profile: (from, ref) => (read.profile = store.profile(from, ref)),
        findings: () => [],
      },
    });
    const outcome = await service.evaluate(context, {
      ...{ scope, snapshotRef: refs.snapshot, profileRef: refs.profile },
      ruleSetVersion: input.ruleSetVersion ?? rules.version,
    });
    if (outcome.data === null || read.profile === null) return { outcome, seen: null };
    if (profile !== undefined && outcome.data.profileDigest !== profile)
      throw new ConnectorError("conflict", "another_profile");
    // The engine leaves out what the caller may not see, but not in which scope that was. So the
    // whole report is made again, and `partOf` leaves out the same things and more.
    const at = Date.parse(outcome.data.evaluatedAt);
    const proof = { snapshot: parseSnapshot(read.snapshot), profile: read.profile, rules, now: at };
    const report = evaluate(proof.snapshot, read.profile, rules, at);
    // The store may have changed its own object while policy was asked again.
    if (
      report.snapshotDigest !== outcome.data.snapshotDigest ||
      report.profileDigest !== outcome.data.profileDigest
    )
      throw new ConnectorError("conflict", "evidence_changed");
    return { outcome, seen: { proof, report } };
  };
  type Run = (context: Context, input: Input, room: Room) => Promise<Result>;
  const evaluating: Run = async (context, input, room) => {
    const scope = scopeOf(context, input.scopeAlias);
    const { outcome, seen } = await evaluated(context, scope, input);
    if (seen === null) return { outcome };
    const held = heldBy(context);
    const { report, missing } = partOf(held, scope, seen.report);
    const known = stored(context, held, scope).findings;
    const data = reported(new View(room, held), report, known);
    return { outcome, data, items: report.findings.length, missing };
  };
  const runs: Readonly<Record<string, Run>> = {
    inspect_security_findings: async (context, input, room) => {
      const { scopeAlias, severity: least = "low", limit = 50, cursor = null } = input;
      const scope = scopeOf(context, scopeAlias);
      const missing: string[] = [];
      // Filtered before the pages are cut, so that a short page does not count what is hidden.
      const findings = (): readonly Finding[] => {
        const own = stored(context, heldBy(context), scope);
        if (own.isHidden) missing.push(HIDDEN);
        if (own.findings.some(({ status }) => status === "unknown"))
          missing.push("findings: unknown");
        return own.findings;
      };
      const seen = new FindingsService({
        ...{ ...host, rules, directory: lookup(context) },
        store: {
          ...{ findings, snapshot: () => null, profile: () => null },
        },
      });
      const outcome = await seen.inspect(context, { scope, severity: least, limit, cursor });
      if (outcome.data === null) return { outcome };
      const held = heldBy(context);
      const view = new View(room, held);
      const { missing: gaps, ...last } = lastReport(context, held, scope);
      // The grant may be narrower than when the engine asked.
      const visible = outcome.data.findings.filter((one) => held.has(one.resource));
      if (visible.length !== outcome.data.findings.length) missing.push(HIDDEN);
      const rows = visible.map((one) => listed(view, one));
      const data = { ...last, findings: rows };
      return { outcome, data, items: rows.length, missing: [...missing, ...gaps] };
    },
    evaluate_security_snapshot: evaluating,
    audit_security_configuration: evaluating,
    create_remediation_plan: async (context, input, room) => {
      const findingRef = findingOf(input.findingRef ?? "");
      const scope = scopeOf(context, input.scopeAlias);
      const { outcome, seen } = await evaluated(context, scope, input);
      if (seen === null) return { outcome };
      const isIt = (one: { readonly findingRef: string }) => one.findingRef === findingRef;
      const held = heldBy(context);
      const finding = stored(context, held, scope).findings.find(isIt);
      // Whoever may not see a finding is told the same as if there were none.
      if (finding === undefined) throw new ConnectorError("not_found", "no_such_finding");
      if (finding.status !== "open") throw new ConnectorError("conflict", "finding_not_open");
      const { report } = partOf(held, scope, seen.report);
      const observed = report.findings.find(isIt);
      if (observed?.result !== "fail") {
        const row = report.coverage.find(({ ruleId }) => ruleId === finding.rule.id);
        const isAnswered = observed === undefined && row?.state === "complete";
        const reason = isAnswered ? "finding_not_shown" : "evidence_old_or_missing";
        throw new ConnectorError("stale_state", reason);
      }
      if (!saysTheSame({ ...finding, result: "fail" }, observed))
        throw new ConnectorError("stale_state", "finding_changed");
      const proposal = propose(context, finding, seen.proof, kinds);
      // What the whole report lacks says nothing about this finding, which was seen.
      return { outcome, data: proposed(new View(room, held), proposal), items: 1, missing: [] };
    },
  };

  return (toolId) => {
    const run = Object.hasOwn(runs, toolId) ? runs[toolId] : undefined;
    if (!run) return undefined;
    return async ({ context, input }) => {
      const room = new Room(host.evidenceClass);
      const none = { ...WHOLE, complete: false, missing: ["result"] };
      try {
        const result = await run(context, input as unknown as Input, room);
        const { provenance, nextCursor } = result.outcome;
        if (!("data" in result)) {
          const { evidenceClass } = host;
          return {
            ...result.outcome,
            provenance: { ...provenance, evidenceClass, coverage: none },
          };
        }
        const { data, items } = result;
        const missing = [...new Set([...result.missing.map(asPart), ...room.missing])].sort();
        const complete = missing.length === 0;
        const from = { ...provenance, coverage: { ...WHOLE, complete, items, missing } };
        return complete
          ? succeed(data, from, nextCursor)
          : partial(data, from, "not_observed", nextCursor);
      } catch (error) {
        return fail(error, {
          operationId: toolId === "inspect_security_findings" ? INSPECT.id : EVALUATE.id,
          ...{ operationVersion: 1, manifestDigest: null, coverage: none },
          ...{ evidenceClass: host.evidenceClass, requests: 0, providerRequestId: null },
          observedAt: new Date(clock.now()).toISOString(),
        });
      }
    };
  };
}
const WHOLE = { complete: true, items: null, pages: null, missing: [] };
