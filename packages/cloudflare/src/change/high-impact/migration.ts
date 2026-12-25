import { canonicalize, structuredDigest, type Sha256 } from "@generatedart/contracts";
import {
  compileSchema,
  ConnectorError,
  RESOURCE_REF_SCHEMA,
  type ResourceRef,
} from "../../core/contracts/index.ts";
import { closed } from "../planner/index.ts";
import type { MigrationFile, MigrationReport } from "../storage/index.ts";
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
  readonly version: 1;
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
  readonly evidenceClass: "synthetic";
  readonly digest: Sha256;
}

/** How old a dry run, a test restore and a rehearsal may each be. */
const FRESH_DAYS = 7;
/** Two spellings of one name are one person. */
const person = (value: string) => value.normalize("NFKC").trim().toLowerCase();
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

export async function simulateMigration(
  input: { readonly migrationRef: string; readonly report: MigrationReport },
  { evidence, now }: { readonly evidence: MigrationEvidence; readonly now: number },
): Promise<MigrationSimulation> {
  const { migrationRef, report } = ownCopy(input);
  const { digest, ...content } = report;
  if (structuredDigest("d1-migration-dry-run/v1", content) !== digest) {
    throw new ConnectorError("plan_mismatch", "the dry run was changed");
  }
  if (!isOpaqueRef(migrationRef)) {
    throw new ConnectorError("invalid_request", "not a migration reference");
  }
  const isFresh = (instant: string) => {
    const age = daysSince(instant, now);
    return age >= 0 && age <= FRESH_DAYS;
  };
  const problems = [...report.problems];
  if (!isFresh(report.inspectedAt)) problems.push("the dry run is too old");
  const change = await lookUp(() => evidence.change(migrationRef), checkChange);
  if (change === null) problems.push("no approved repository change is known");
  else {
    if (person(change.author) === person(change.approvedBy))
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
  const all = [...new Set(problems)];
  const simulation: Omit<MigrationSimulation, "digest"> = {
    ...{ schema: "D1MigrationSimulation", version: 1, database: report.database, migrationRef },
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
    ...{ isEligible: all.length === 0, isApplied: false, evidenceClass: "synthetic" },
  };
  return { ...simulation, digest: structuredDigest("d1-migration-simulation/v1", simulation) };
}
