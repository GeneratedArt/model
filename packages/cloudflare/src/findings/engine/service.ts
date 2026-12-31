import {
  type AliasDirectory,
  type AuthorizationDecision,
  type Authorizer,
  type Clock,
  ConnectorError,
  type Context,
  type CursorSealer,
  fail,
  type OperationDescriptor,
  type Outcome,
  parseDescriptor,
  partial,
  type Provenance,
  requireContext,
  type ResourceRef,
  succeed,
} from "../../core/contracts/index.ts";
import { evaluate, sealReport } from "./evaluate.ts";
import { expire, type Finding } from "./ledger.ts";
import { isAtLeast, type ProfileBase, type Report, type RuleSet, type Severity } from "./model.ts";
import { parseSnapshot, snapshotDigest } from "./snapshot.ts";

const local = (id: string): OperationDescriptor =>
  parseDescriptor({
    ...{ id, version: 1, transport: "local", method: null, path: null, scope: "none" },
    ...{ targetKind: null, risk: "READ", dataClass: "configuration" },
    pagination: { mode: id === "findings.inspect" ? "cursor" : "single", maxPageSize: null },
    ...{ permissionCandidates: [], entitlement: null, sourceRevision: null, disabledReason: null },
  });
/** Both work on stored evidence and send nothing. Policy decides them like any other operation. */
export const INSPECT = local("findings.inspect");
export const EVALUATE = local("findings.evaluate");

/** Private storage that the host provides. Everything it returns is checked again. */
export interface FindingsStore<Profile> {
  /** A snapshot by digest, or null. */
  snapshot(context: Context, ref: string): unknown;
  /** The profile in force, already parsed. */
  profile(context: Context, ref: string): Profile | null;
  findings(context: Context): readonly Finding[];
}

export interface FindingsPorts<Profile> {
  readonly store: FindingsStore<Profile>;
  readonly rules: RuleSet<Profile>;
  readonly authorizer: Authorizer;
  readonly directory: AliasDirectory;
  readonly clock: Pick<Clock, "now">;
  readonly cursors: CursorSealer;
}

/** These describe the zone or account as a whole. */
const OF_THE_WHOLE: readonly string[] = ["account", "zone", "zone_setting"];
/** Says that something was left out, and not what. */
const HIDDEN = "resources outside the grant";
const denied = () => new ConnectorError("policy_denied", "not available to this caller");

/** Read-only access to findings for the tool registry. */
export class FindingsService<Profile extends ProfileBase> {
  readonly #p: FindingsPorts<Profile>;
  constructor(ports: FindingsPorts<Profile>) {
    this.#p = ports;
  }

  /** Evaluates a stored snapshot. `ruleSetVersion` must be the one that is loaded. */
  async evaluate(
    given: Context,
    input: {
      readonly scope: ResourceRef;
      readonly snapshotRef: string;
      readonly profileRef: string;
      readonly ruleSetVersion: string;
    },
  ): Promise<Outcome<Report>> {
    return this.#answer(given, EVALUATE, input.scope, (context) => {
      const { store, rules, clock } = this.#p;
      if (input.ruleSetVersion !== rules.version) {
        throw new ConnectorError("conflict", "another version of the rules is loaded");
      }
      const stored = store.snapshot(context, input.snapshotRef);
      const profile = store.profile(context, input.profileRef);
      if (stored === null || profile === null) throw denied();
      const snapshot = parseSnapshot(stored);
      if (snapshot.projectKey !== context.projectKey) throw denied();
      if (snapshot.environment !== context.environment) throw denied();
      if (snapshotDigest(snapshot) !== input.snapshotRef) {
        throw new ConnectorError("conflict", "the snapshot was changed");
      }
      const { digest: _, ...report } = evaluate(snapshot, profile, rules, clock.now());
      const own = (one: { readonly resource: ResourceRef; readonly scopeAlias: string }) =>
        this.#sees(context, one.resource, one.scopeAlias);
      const findings = report.findings.filter(own);
      const coverage = report.coverage.filter(
        ({ scopeAlias }) => scopeAlias === null || this.#holds(context, scopeAlias),
      );
      const gaps = coverage.flatMap(({ ruleId, missing }) =>
        missing.map((what) => `${ruleId}: ${what}`),
      );
      const isHidden = coverage.length !== report.coverage.length;
      if (isHidden || findings.length !== report.findings.length) gaps.push(HIDDEN);
      return {
        ...{
          data: sealReport({ ...report, findings, coverage }),
          evidenceClass: report.evidenceClass,
        },
        ...{ items: findings.length, missing: [...new Set(gaps)].slice(0, 100), cursor: null },
      };
    });
  }

  async inspect(
    given: Context,
    input: {
      readonly scope: ResourceRef;
      readonly severity: Severity;
      readonly limit: number;
      readonly cursor: string | null;
    },
  ): Promise<Outcome<{ readonly findings: readonly Finding[] }>> {
    return this.#answer(given, INSPECT, input.scope, (context, revision) => {
      const { store, clock, cursors } = this.#p;
      const { scope, severity, limit, cursor } = input;
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new ConnectorError("invalid_request", "/limit: 1 to 100");
      }
      const query = { scope: { ...scope }, severity, limit };
      const binding = { context, operationId: INSPECT.id, query, revision };
      const after = cursor === null ? "" : cursors.open(binding, cursor, clock.now());
      const all = store
        .findings(context)
        .filter(
          (f) => f.projectKey === context.projectKey && f.environment === context.environment,
        );
      const wanted = all
        .filter((f) => f.scopeAlias === scope.alias || f.scopeAlias === scope.scopeAlias)
        .filter((f) => isAtLeast(f.severity, severity));
      const visible = wanted.filter((f) => this.#sees(context, f.resource, f.scopeAlias));
      const missing = visible.length === wanted.length ? [] : [HIDDEN];
      const rest = visible
        .filter((f) => f.findingRef > after)
        .sort((a, b) => (a.findingRef < b.findingRef ? -1 : 1));
      const page = rest.slice(0, limit).map((f) => expire(f, clock.now(), "time"));
      const last = page.at(-1);
      const more = rest.length > limit && last !== undefined;
      const isReal = page.length > 0 && page.every((f) => f.evidenceClass === "observed");
      return {
        ...{ data: { findings: page }, items: page.length, missing },
        evidenceClass: isReal ? "observed" : "synthetic",
        cursor: more ? cursors.seal(binding, last.findingRef, clock.now()) : null,
      };
    });
  }

  /**
   * A caller sees what it was granted. A zone or account shows itself and its settings, and not
   * what lies in it: another project may own that, and every other tool hides it.
   */
  #sees(context: Context, resource: ResourceRef, scopeAlias: string): boolean {
    if (this.#p.directory.resolve(context, resource) !== null) return true;
    return OF_THE_WHOLE.includes(resource.kind) && this.#holds(context, scopeAlias);
  }

  /** Whether the caller was granted this zone or account as a whole. */
  #holds(context: Context, scopeAlias: string): boolean {
    const { environment } = context;
    return (["zone", "account"] as const).some((kind) => {
      const ref = { kind, alias: scopeAlias, scopeAlias, environment };
      return this.#p.directory.resolve(context, ref) !== null;
    });
  }

  async #answer<T>(
    given: Context,
    descriptor: OperationDescriptor,
    target: ResourceRef,
    work: (
      context: Context,
      revision: string,
    ) => {
      readonly data: T;
      readonly items: number;
      readonly missing: readonly string[];
      readonly evidenceClass: Provenance["evidenceClass"];
      readonly cursor: string | null;
    },
  ): Promise<Outcome<T>> {
    const provenance = (
      items: number | null,
      missing: readonly string[],
      evidenceClass: Provenance["evidenceClass"],
    ): Provenance => ({
      ...{ operationId: descriptor.id, operationVersion: 1, manifestDigest: null, evidenceClass },
      observedAt: new Date(this.#p.clock.now()).toISOString(),
      coverage: { complete: missing.length === 0, items, pages: null, missing },
      ...{ requests: 0, providerRequestId: null },
    });
    try {
      const context = requireContext(given);
      if (!(this.#p.clock.now() < Date.parse(context.deadline))) {
        throw new ConnectorError("deadline_exceeded", "the deadline has passed");
      }
      const before = await this.#ask(context, descriptor, target);
      const { data, items, missing, evidenceClass, cursor } = work(context, before);
      // Access may have ended while this was put together.
      if ((await this.#ask(context, descriptor, target)) !== before) throw denied();
      const from = provenance(items, missing, evidenceClass);
      return missing.length === 0
        ? succeed(data, from, cursor)
        : partial(data, from, "some of it was not observed", cursor);
    } catch (error) {
      return fail(error, provenance(null, [], "synthetic"));
    }
  }

  async #ask(
    context: Context,
    descriptor: OperationDescriptor,
    target: ResourceRef,
  ): Promise<string> {
    const request = { context, descriptor, target, approval: null };
    let decision: AuthorizationDecision;
    try {
      decision = await this.#p.authorizer.authorize(request);
    } catch {
      throw denied();
    }
    if ((decision.allowed as unknown) !== true) throw denied();
    return `${decision.grantRevision}/${decision.policyRevision}`;
  }
}
