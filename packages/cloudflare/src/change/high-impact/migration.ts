import { canonicalize, structuredDigest, type Sha256 } from "@generatedart/contracts";
import {
  compileSchema,
  ConnectorError,
  requireContext,
  RESOURCE_REF_SCHEMA,
  type Clock,
  type Context,
  type ResourceRef,
} from "../../core/contracts/index.ts";
import { closed, isSamePerson, type ChangePlanner } from "../planner/index.ts";
import {
  parseMigrationReport,
  type MigrationFile,
  type MigrationReport,
} from "../storage/index.ts";
import { daysSince, DIGEST, INSTANT, isAbout, isOpaqueRef, lookUp, ownCopy } from "./evidence.ts";

// Judges whether an owner could be asked to apply a D1 migration. Nothing here applies one, and
// no operation of the connector can.

/** The reviewed change in the repository that brought the migration files. */
export interface ApprovedChange {
  readonly commit: string;
  readonly author: string;
  readonly approvedBy: string;
  readonly files: readonly MigrationFile[];
}

/** What happened when the migration ran on a restored copy with real rows. */
export interface Rehearsal {
  readonly resource: ResourceRef;
  /** The dry run it belongs to, and so the schema and files. */
  readonly reportDigest: Sha256;
  readonly rehearsedAt: string;
  /** Questions about the rows, asked before and after. None is not a pass. */
  readonly checks: readonly { readonly name: string; readonly hasPassed: boolean }[];
}

export interface MigrationEvidence {
  change(migrationRef: string): Promise<ApprovedChange | null>;
  rehearsal(reportDigest: Sha256): Promise<Rehearsal | null>;
}

export interface MigrationSimulation {
  readonly schema: "D1MigrationSimulation";
  readonly version: 2;
  readonly projectKey: string;
  /** In force when it was judged. A dry run made under others is a problem. */
  readonly policyRevision: string;
  readonly grantRevision: string;
  /** Of the dry run, like the evidence class. */
  readonly manifestDigest: Sha256;
  readonly database: ResourceRef;
  readonly migrationRef: string;
  readonly commit: string | null;
  readonly reportDigest: Sha256;
  readonly isDestructive: boolean;
  readonly problems: readonly string[];
  /** What the owner would do by hand, in order. */
  readonly procedure: readonly string[];
  readonly compensation: string;
  readonly isEligible: boolean;
  /** Always false. */
  readonly isApplied: false;
  readonly evidenceClass: MigrationReport["evidenceClass"];
  readonly digest: Sha256;
}

/** How old a dry run, a test restore and a rehearsal may each be. */
const FRESH_DAYS = 7;
const name = { type: "string", minLength: 1, maxLength: 200 } as const;

const checkChange = compileSchema<ApprovedChange>(
  closed({
    commit: { type: "string", pattern: "^[0-9a-f]{40}$" },
    ...{ author: name, approvedBy: name },
    files: { type: "array", maxItems: 1000, items: closed({ name, digest: DIGEST }) },
  }),
);
const checkRehearsal = compileSchema<Rehearsal>(
  closed({
    ...{ resource: RESOURCE_REF_SCHEMA, reportDigest: DIGEST, rehearsedAt: INSTANT },
    checks: {
      ...{ type: "array", maxItems: 100 },
      items: closed({ name, hasPassed: { type: "boolean" } }),
    },
  }),
);

/**
 * Judges a dry run of the caller's own project. No approval is asked for, because nothing is
 * applied: `isEligible` only means that an owner can be asked for one.
 */
export async function simulateMigration(
  context: Context,
  input: { readonly migrationRef: string; readonly report: MigrationReport },
  ports: {
    readonly planner: Pick<ChangePlanner, "authorize" | "manifestDigest">;
    readonly evidence: MigrationEvidence;
    readonly clock: Pick<Clock, "now">;
  },
): Promise<MigrationSimulation> {
  requireContext(context);
  const { migrationRef, report: value } = ownCopy(input);
  const report = parseMigrationReport(value);
  const { digest } = report;
  if (!isOpaqueRef(migrationRef)) {
    throw new ConnectorError("invalid_request", "not a migration reference");
  }
  const isOurs =
    report.projectKey === context.projectKey && report.database.environment === context.environment;
  if (!isOurs) throw new ConnectorError("policy_denied", "the dry run is of another project");
  const { evidence, clock, planner } = ports;
  const { policyRevision, grantRevision } = await planner.authorize(context, report.database);
  const now = clock.now();
  const isFresh = (instant: string) => {
    const age = daysSince(instant, now);
    return age >= 0 && age <= FRESH_DAYS;
  };
  const problems = [...report.problems];
  if (!report.isEligible && problems.length === 0) problems.push("the dry run is incomplete");
  if (report.manifestDigest !== planner.manifestDigest)
    problems.push("the operation manifest changed since the dry run");
  if (!isFresh(report.inspectedAt)) problems.push("the dry run is too old");
  if (report.policyRevision !== policyRevision || report.grantRevision !== grantRevision) {
    problems.push("the grant or policy changed since the dry run");
  }
  const change = await lookUp(() => evidence.change(migrationRef), checkChange);
  if (change === null) problems.push("no approved repository change is known");
  else {
    if (isSamePerson(change.author, change.approvedBy))
      problems.push("its author approved the change");
    const files = (list: readonly MigrationFile[]) =>
      canonicalize(list.map(({ name, digest }) => `${digest} ${name}`).toSorted());
    // A file that the dry run never saw would be applied too.
    if (files(report.pending) !== files(change.files)) {
      problems.push("the pending files are not exactly the approved ones");
    }
  }
  if (report.pending.length === 0) problems.push("no file is pending");
  // Even an added column can break rows or readers, so every migration needs all of this.
  const { restoredAt } = report;
  const isRestorable = report.restore === "proven" && restoredAt !== null && isFresh(restoredAt);
  // That the provider has no restore point is a problem of the dry run already.
  if (!isRestorable && report.restore !== "unavailable") {
    problems.push("no recent test restore is known");
  }
  const rehearsal = await lookUp(() => evidence.rehearsal(digest), checkRehearsal);
  const isKnown =
    rehearsal !== null && isAbout(rehearsal, report.database) && rehearsal.reportDigest === digest;
  if (!isKnown) problems.push("it was not rehearsed on a restored copy");
  else {
    if (!isFresh(rehearsal.rehearsedAt)) problems.push("the rehearsal is too old");
    if (rehearsal.checks.length === 0) problems.push("the rehearsal checked no row");
    const failed = rehearsal.checks.filter(({ hasPassed }) => !hasPassed).length;
    if (failed > 0) problems.push(`${failed} checks of the rows failed`);
  }
  const current = await planner.authorize(context, report.database);
  if (current.policyRevision !== policyRevision || current.grantRevision !== grantRevision)
    problems.push("authorization changed while reading the migration evidence");
  const all = [...new Set(problems)];
  const simulation: Omit<MigrationSimulation, "digest"> = {
    ...{ schema: "D1MigrationSimulation", version: 2, projectKey: context.projectKey },
    ...{ policyRevision, grantRevision, manifestDigest: report.manifestDigest },
    ...{ database: report.database, migrationRef },
    ...{ commit: change?.commit ?? null, reportDigest: digest, problems: all },
    isDestructive: report.isDestructive,
    procedure: [
      "stop the writers, or make sure that old and new code both work with both shapes",
      "note the provider's restore point",
      "apply the approved files with the project's own release process",
      "ask the questions of the rehearsal again",
      "start the writers",
    ],
    compensation: report.isDestructive
      ? "restore the noted point; every row written after it is lost"
      : "correct it with another migration",
    ...{ isEligible: all.length === 0, isApplied: false },
    evidenceClass: report.evidenceClass,
  };
  return { ...simulation, digest: structuredDigest("d1-migration-simulation/v2", simulation) };
}
