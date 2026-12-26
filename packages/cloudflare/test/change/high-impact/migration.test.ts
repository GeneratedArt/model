import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256, structuredDigest } from "@generatedart/contracts";
import { ConnectorError } from "@generatedart/cloudflare";
import { fixtureRef } from "@generatedart/cloudflare/core/fixtures";
import {
  simulateMigration,
  type ApprovedChange,
  type Rehearsal,
} from "@generatedart/cloudflare/change/high-impact";
import type { MigrationReport } from "@generatedart/cloudflare/change/storage";

const NOW = Date.parse("2026-01-10T00:00:00.000Z");
const database = fixtureRef({ kind: "d1_database", alias: "catalogue" });
const file = { name: "0002_next.sql", digest: sha256("ALTER TABLE works ADD year INTEGER") };

const dryRun = (fields: Partial<MigrationReport> = {}): MigrationReport => {
  const report: Omit<MigrationReport, "digest"> = {
    ...{ schema: "D1MigrationDryRun", version: 1, database, pending: [file] },
    ...{ schemaDigest: sha256("schema"), differences: [], dataStatements: 0, notes: [] },
    ...{ isDestructive: false, restore: "proven", problems: [], alternative: "", isEligible: true },
    ...{ inspectedAt: "2026-01-08T00:00:00.000Z", restoredAt: "2026-01-07T00:00:00.000Z" },
    ...fields,
  };
  return { ...report, digest: structuredDigest("d1-migration-dry-run/v1", report) };
};
const simulate = (
  options: {
    migrationRef?: string;
    report?: MigrationReport;
    change?: object | null;
    rehearsal?: object | null;
  } = {},
) => {
  const report = options.report ?? dryRun();
  const change = {
    ...{ commit: "1".repeat(40), author: "a", approvedBy: "b", files: [file] },
    ...options.change,
  } as unknown as ApprovedChange;
  const rehearsal = {
    ...{ resource: database, reportDigest: report.digest },
    ...{ rehearsedAt: "2026-01-09T00:00:00.000Z", checks: [{ name: "count", hasPassed: true }] },
    ...options.rehearsal,
  } as unknown as Rehearsal;
  return simulateMigration(
    { migrationRef: options.migrationRef ?? "mig_0002", report },
    {
      evidence: {
        change: () => Promise.resolve(options.change === null ? null : change),
        rehearsal: () => Promise.resolve(options.rehearsal === null ? null : rehearsal),
      },
      now: NOW,
    },
  );
};

void test("a reviewed and rehearsed migration may be put to the owner, and is not applied", async () => {
  const result = await simulate();
  assert.deepEqual(result.problems, []);
  assert.equal(result.isEligible, true);
  assert.equal(result.isApplied, false);
  assert.equal(result.evidenceClass, "synthetic");
  assert.equal((await simulate()).digest, result.digest);
  const destructive = await simulate({ report: dryRun({ isDestructive: true }) });
  assert.match(destructive.compensation, /is lost/);
});

void test("anything missing, old, failed or changed makes it ineligible", async () => {
  const cases: readonly [string, Parameters<typeof simulate>[0], RegExp][] = [
    ["a failed dry run", { report: dryRun({ problems: ["statement 1 fails"] }) }, /statement 1/],
    ["no restore test", { report: dryRun({ restore: "unproven" }) }, /test restore/],
    ["an old dry run", { report: dryRun({ inspectedAt: "2025-01-08T00:00:00.000Z" }) }, /dry run/],
    [
      "a dry run from tomorrow",
      { report: dryRun({ inspectedAt: "2026-01-11T00:00:00.000Z" }) },
      /dry run/,
    ],
    [
      "an old restore test",
      { report: dryRun({ restoredAt: "2025-01-08T00:00:00.000Z", isDestructive: true }) },
      /test restore/,
    ],
    ["a restore test without a date", { report: dryRun({ restoredAt: null }) }, /test restore/],
    ["the same person", { change: { author: "alice", approvedBy: "Alice " } }, /author approved/],
    ["the same login", { change: { author: "@alice", approvedBy: "a\u200blice" } }, /author app/],
    ["a filler", { change: { author: "alice", approvedBy: "alice\u3164" } }, /author approved/],
    ["the same name", { change: { author: "A  B", approvedBy: "a b" } }, /author approved/],
    ["no change", { change: null }, /repository change/],
    ["a branch as commit", { change: { commit: "main" } }, /repository change/],
    ["own approval", { change: { approvedBy: "a" } }, /author approved/],
    ["another file", { change: { files: [{ ...file, digest: sha256("x") }] } }, /approved ones/],
    [
      "a file that the dry run never saw",
      { change: { files: [file, { name: "0003_drop.sql", digest: sha256("DROP TABLE works") }] } },
      /approved ones/,
    ],
    ["no file", { report: dryRun({ pending: [] }), change: { files: [] } }, /no file is pending/],
    ["no rehearsal", { rehearsal: null }, /not rehearsed/],
    ["of another dry run", { rehearsal: { reportDigest: sha256("x") } }, /not rehearsed/],
    [
      "on another database",
      { rehearsal: { resource: { ...database, alias: "else" } } },
      /not rehearsed/,
    ],
    ["long ago", { rehearsal: { rehearsedAt: "2025-12-09T00:00:00.000Z" } }, /too old/],
    ["in the future", { rehearsal: { rehearsedAt: "2026-02-09T00:00:00.000Z" } }, /too old/],
    ["without checks", { rehearsal: { checks: [] } }, /checked no row/],
    [
      "with a failed check",
      { rehearsal: { checks: [{ name: "count", hasPassed: false }] } },
      /1 checks of the rows failed/,
    ],
  ];
  for (const [name, options, reason] of cases) {
    const result = await simulate(options);
    assert.equal(result.isEligible, false, name);
    assert.equal(result.problems.length, 1, name);
    assert.match(result.problems.join(), reason, name);
  }
  const report = dryRun({ restore: "unproven" });
  const changing = simulate({ report });
  Object.assign(report, dryRun());
  assert.equal((await changing).isEligible, false);
  await assert.rejects(simulate({ report: { ...dryRun(), problems: ["x"] } }), ConnectorError);
  // What could be a token is not repeated in a report.
  for (const migrationRef of [
    ["ghp", "canarycanary"].join("_"),
    `mig_${"a".repeat(37)}`,
    "mig 1",
  ]) {
    await assert.rejects(
      simulate({ migrationRef }),
      (error) => error instanceof ConnectorError && !error.reason.includes("canary"),
    );
  }
});
