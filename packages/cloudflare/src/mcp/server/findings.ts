import {
  type Clock,
  ConnectorError,
  type Context,
  type CursorSealer,
  fail,
  type Outcome,
  partial,
  type Provenance,
  type ResourceRef,
  type Schema,
  succeed,
  type AliasDirectory,
  type Authorizer,
} from "../../core/contracts/index.ts";
import {
  EVALUATE,
  type Finding,
  FindingsService,
  type FindingsStore,
  type Observed,
  parseSnapshot,
  type Report,
  type RuleSet,
  SEVERITIES,
  type Severity,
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
}
export interface FindingsHost {
  readonly store: FindingsSource;
  readonly rules?: RuleSet<SecurityProfile>;
  readonly directory: AliasDirectory;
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
  ...{ observedFrom: orNull(instant), observedTo: orNull(instant), evaluatedAt: instant },
  findings: list(object({ ...common, result: oneOf("fail", "unknown") }), MOST),
  coverage: list(
    object({
      ...{ rule: text(80), scopeAlias: orNull(alias), state: oneOf("complete", "partial", "none") },
      missing: list(word, 12),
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
      ...{ findingRef: ref, snapshotDigest: digest, observedAt: instant },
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

const pairs = (room: Room, all: Values) =>
  room.list(Object.entries(all), FIELDS, "finding/values").map(([name, value]) => ({
    name: room.text(name, "finding/values"),
    value: room.text(shown(value), "finding/values", name),
  }));
const described = (room: Room, one: Omit<Observed, "result">) => ({
  ...{
    findingRef: findingRefFor(one.findingRef),
    rule: one.rule.id,
    ruleVersion: one.rule.version,
  },
  condition: room.text(one.condition, "finding/condition"),
  ...{ resourceKind: one.resource.kind, resourceAlias: one.resource.alias },
  ...{ scopeAlias: one.scopeAlias, severity: one.severity, confidence: one.confidence },
  why: room.text(one.why, "finding/why"),
  ...{ actual: pairs(room, one.actual), expected: pairs(room, one.expected) },
  moreItems: one.others.length,
  evidence: room
    .list(one.evidence, 12, "finding/evidence")
    .map(({ section, observedAt }) => ({ section, observedAt })),
});
const listed = (room: Room, one: Finding) => ({
  ...{ ...described(room, one), status: one.status },
  ...{ firstSeenAt: one.firstSeenAt, lastSeenAt: one.lastSeenAt },
  acceptedUntil: one.disposition?.expiresAt ?? null,
});

const RESULTS = ["fail", "unknown"];
/** The worst come first, so that a long report loses its least important end. */
const worstFirst = (a: Observed, b: Observed) =>
  RESULTS.indexOf(a.result) - RESULTS.indexOf(b.result) ||
  SEVERITIES.indexOf(b.severity) - SEVERITIES.indexOf(a.severity) ||
  (a.findingRef < b.findingRef ? -1 : 1);

function reported(room: Room, report: Report) {
  const { ruleSetVersion, snapshotDigest, profileDigest } = report;
  return {
    ...{ ruleSetVersion, snapshotDigest, profileDigest },
    ...{ observedFrom: report.observedFrom, observedTo: report.observedTo },
    evaluatedAt: report.evaluatedAt,
    findings: room
      .list(report.findings.toSorted(worstFirst), MOST, "report/findings")
      .map((one) => ({ ...described(room, one), result: one.result })),
    coverage: room
      .list(report.coverage, MOST, "report/coverage")
      .map(({ ruleId, scopeAlias, state, missing }) => ({
        ...{ rule: ruleId, scopeAlias, state },
        missing: room.list(missing, 12, "report/coverage").map(asPart),
      })),
  };
}

const proposed = (room: Room, proposal: Proposal) => {
  const { intent, target, baseline, finding } = proposal;
  const say = (line: string) => room.text(line, "proposal/text");
  const all = (some: readonly string[]) => room.list(some, 20, "proposal/text").map(say);
  return {
    ...{ findingRef: findingRefFor(finding.findingRef), snapshotDigest: baseline.snapshotDigest },
    ...{ observedAt: baseline.observedAt, resourceKind: target.kind },
    ...{ resourceAlias: target.alias, scopeAlias: target.scopeAlias },
    ...{ by: proposal.by, risk: proposal.risk, moreItems: proposal.others.length },
    ...{ actual: pairs(room, proposal.actual), expected: pairs(room, proposal.expected) },
    ...{ summary: say(proposal.summary), steps: all(proposal.steps) },
    ...{ alternatives: all(proposal.alternatives), affects: all(proposal.affects) },
    rollback: say(proposal.rollback),
    change: intent && { kind: intent.changeKind, to: intent.desiredSpec },
    ...{ unsupportedChange: proposal.unsupportedChange, audience: "private" },
  };
};

/** The registry lets only names pass, so a gap such as `a rule: dns: stale` becomes one. */
const asPart = (part: string): string => {
  const [first = "", ...rest] = part.replaceAll(" ", "_").replace(/:_/g, ": ").split(": ");
  return rest.length === 0 ? first : `${first}: ${rest.join("/")}`;
};

/** One adapter for each of these tools. They read what is stored and send nothing. */
export function findingAdapters(host: FindingsHost): (toolId: string) => Adapter | undefined {
  const { store, directory, clock } = host;
  const rules = host.rules ?? RULES;
  const service = new FindingsService({ ...host, rules });
  const kinds = new Set(host.changeKinds.filter((kind) => CONFIGURABLE.includes(kind)));

  /** The zone or the account of this name. Without a grant for either, policy refuses the zone. */
  const scopeOf = (context: Context, name: string): ResourceRef => {
    const { environment } = context;
    const [zone, account] = (["zone", "account"] as const).map((kind) => ({
      ...{ kind, alias: name, scopeAlias: name, environment },
    })) as [ResourceRef, ResourceRef];
    return directory.resolve(context, account) === null ? zone : account;
  };
  const evaluated = async (context: Context, input: Input) => {
    const { snapshotDigest: snapshot, profileDigest: profile } = input;
    const now = store.current(context);
    const refs = { snapshot: snapshot ?? now?.snapshot, profile: profile ?? now?.profile };
    if (refs.snapshot === undefined || refs.profile === undefined)
      throw new ConnectorError("not_found", "no_evidence");
    const outcome = await service.evaluate(context, {
      ...{ scope: scopeOf(context, input.scopeAlias), snapshotRef: refs.snapshot },
      ...{ profileRef: refs.profile, ruleSetVersion: input.ruleSetVersion ?? rules.version },
    });
    if (outcome.data !== null && profile !== undefined && outcome.data.profileDigest !== profile)
      throw new ConnectorError("conflict", "another_profile");
    return { outcome, refs: { snapshot: refs.snapshot, profile: refs.profile } };
  };
  type Run = (context: Context, input: Input, room: Room) => Promise<Outcome<unknown>>;
  const evaluating: Run = async (context, input, room) => {
    const { outcome } = await evaluated(context, input);
    if (outcome.data === null) return outcome;
    // The engine reports on all that the caller holds. Only this scope was asked for.
    const isHere = (one: string | null) => one === null || one === input.scopeAlias;
    const findings = outcome.data.findings.filter((one) => isHere(one.scopeAlias));
    const coverage = outcome.data.coverage.filter((one) => isHere(one.scopeAlias));
    const { provenance } = outcome;
    // What it names without a rule is about the whole report, such as something out of sight.
    const missing = [
      ...provenance.coverage.missing.filter((part) => !part.includes(": ")),
      ...coverage.flatMap(({ ruleId, missing: gaps }) => gaps.map((gap) => `${ruleId}: ${gap}`)),
    ];
    const seen = { complete: missing.length === 0, items: findings.length, pages: null, missing };
    const from = { ...provenance, coverage: seen };
    const data = reported(room, { ...outcome.data, findings, coverage });
    return missing.length === 0 ? succeed(data, from) : partial(data, from, "not_observed");
  };
  const runs: Readonly<Record<string, Run>> = {
    inspect_security_findings: async (context, input, room) => {
      const { scopeAlias, severity: least = "low", limit = 50, cursor = null } = input;
      const scope = scopeOf(context, scopeAlias);
      const outcome = await service.inspect(context, { scope, severity: least, limit, cursor });
      if (outcome.data === null) return outcome;
      const findings = outcome.data.findings.map((one) => listed(room, one));
      return { ...outcome, data: { findings } };
    },
    evaluate_security_snapshot: evaluating,
    audit_security_configuration: evaluating,
    create_remediation_plan: async (context, input, room) => {
      const findingRef = findingOf(input.findingRef ?? "");
      // Whoever may not see a finding is told the same as if there were none.
      const { outcome, refs } = await evaluated(context, input);
      if (outcome.data === null) return outcome;
      const isSeen = outcome.data.findings.some((one) => one.findingRef === findingRef);
      const finding = store.findings(context).find((one) => one.findingRef === findingRef);
      const profile = store.profile(context, refs.profile);
      if (!isSeen || finding === undefined || profile === null)
        throw new ConnectorError("not_found", "no_such_finding");
      const snapshot = parseSnapshot(store.snapshot(context, refs.snapshot));
      const proof = { snapshot, profile, rules, now: clock.now() };
      const proposal = propose(context, finding, proof, kinds);
      // What the whole report lacks says nothing about this finding, which was seen.
      const provenance = { ...outcome.provenance, coverage: { ...WHOLE, items: 1 } };
      return succeed(proposed(room, proposal), provenance);
    },
  };

  return (toolId) => {
    const run = Object.hasOwn(runs, toolId) ? runs[toolId] : undefined;
    if (!run) return undefined;
    return async ({ context, input }) => {
      const room = new Room(host.evidenceClass);
      try {
        const outcome = await run(context, input as unknown as Input, room);
        if (outcome.data === null) return outcome;
        const { provenance, nextCursor } = outcome;
        const { coverage } = provenance;
        const missing = [...new Set([...coverage.missing.map(asPart), ...room.missing])].sort();
        if (missing.length === 0) return outcome;
        const full = { ...provenance, coverage: { ...coverage, complete: false, missing } };
        return partial(outcome.data, full, "not_observed", nextCursor);
      } catch (error) {
        return fail(error, {
          ...{ operationId: EVALUATE.id, operationVersion: 1, manifestDigest: null },
          ...{ evidenceClass: host.evidenceClass, requests: 0, providerRequestId: null },
          observedAt: new Date(clock.now()).toISOString(),
          coverage: { ...WHOLE, complete: false, missing: ["result"] },
        });
      }
    };
  };
}
const WHOLE = { complete: true, items: null, pages: null, missing: [] };
