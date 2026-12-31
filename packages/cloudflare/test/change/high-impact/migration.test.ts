import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256, structuredDigest } from "@generatedart/contracts";
import { ConnectorError, type Context } from "@generatedart/cloudflare";
import { fixtureRef } from "@generatedart/cloudflare/core/fixtures";
import { MANIFEST } from "@generatedart/cloudflare/core/operations";
import {
  simulateMigration,
  type ApprovedChange,
  type Rehearsal,
} from "@generatedart/cloudflare/change/high-impact";
import type { MigrationReport } from "@generatedart/cloudflare/change/storage";
import { FixtureCloud, setup } from "../support/cloud.ts";

const NOW = Date.parse("2026-01-10T00:00:00.000Z");
const database = fixtureRef({ kind: "d1_database", alias: "catalogue" });
const file = { name: "0002_next.sql", digest: sha256("ALTER TABLE works ADD year INTEGER") };

const dryRun = (fields: Partial<MigrationReport> = {}): MigrationReport => {
  const report: Omit<MigrationReport, "digest"> = {
    ...{ schema: "D1MigrationDryRun", version: 2, projectKey: "atlas", database, pending: [file] },
    ...{ operations: ["d1.schema.inspect", "d1.bookmark.get"], manifestDigest: MANIFEST.digest },
    ...{ policyRevision: "policy-1", grantRevision: "grant-1", evidenceClass: "synthetic" },
    ...{ schemaDigest: sha256("schema"), differences: [], dataStatements: 0, notes: [] },
    ...{ isDestructive: false, restore: "proven", problems: [], alternative: "", isEligible: true },
    ...{ inspectedAt: "2026-01-08T00:00:00.000Z", restoredAt: "2026-01-07T00:00:00.000Z" },
    ...fields,
  };
  return { ...report, digest: structuredDigest("d1-migration-dry-run/v2", report) };
};
const simulate = (
  options: {
    migrationRef?: string;
    report?: MigrationReport;
    change?: object | null;
    rehearsal?: object | null;
    context?: Partial<Context>;
    isAllowed?: boolean;
    onEvidence?: () => void;
  } = {},
) => {
  const w = setup([], new FixtureCloud({}));
  w.clock.advance(NOW - w.clock.now());
  w.authorizer.rule = ({ descriptor }) =>
    descriptor.id === "change.plan" && options.isAllowed !== false;
  const seen = <T>(value: T) => {
    options.onEvidence?.();
    return Promise.resolve(value);
  };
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
    w.context(options.context),
    { migrationRef: options.migrationRef ?? "mig_0002", report },
    {
      evidence: {
        change: () => seen(options.change === null ? null : change),
        rehearsal: () => seen(options.rehearsal === null ? null : rehearsal),
      },
      ...{ planner: w.planner, clock: w.clock },
    },
  );
};

void test("a reviewed and rehearsed migration may be put to the owner, and is not applied", async () => {
  const result = await simulate();
  assert.deepEqual(result.problems, []);
  assert.equal(result.isEligible, true);
  assert.equal(result.isApplied, false);
  assert.equal(result.evidenceClass, "synthetic");
  assert.deepEqual(
    [result.projectKey, result.policyRevision, result.grantRevision, result.manifestDigest],
    ["atlas", "policy-1", "grant-1", MANIFEST.digest],
  );
  const observed = await simulate({ report: dryRun({ evidenceClass: "observed" }) });
  assert.equal(observed.evidenceClass, "observed");
  assert.equal((await simulate()).digest, result.digest);
  const destructive = await simulate({ report: dryRun({ isDestructive: true }) });
  assert.match(destructive.compensation, /is lost/);
});

void test("anything missing, old, failed or changed makes it ineligible", async () => {
  const cases: readonly [string, Parameters<typeof simulate>[0], RegExp][] = [
    [
      "an older manifest",
      { report: dryRun({ manifestDigest: sha256("older") }) },
      /manifest changed/,
    ],
    ["a failed dry run", { report: dryRun({ problems: ["statement 1 fails"] }) }, /statement 1/],
    ["another policy", { report: dryRun({ policyRevision: "policy-0" }) }, /policy changed/],
    ["another grant", { report: dryRun({ grantRevision: "grant-0" }) }, /grant or policy/],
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

void test("a dry run of somebody else is not judged, and no evidence is looked up", async () => {
  const cases: readonly [string, Parameters<typeof simulate>[0]][] = [
    ["another project", { context: { projectKey: "borealis" } }],
    ["another environment", { context: { environment: "preview" } }],
    ["a report of another project", { report: dryRun({ projectKey: "borealis" }) }],
    ["not allowed", { isAllowed: false }],
  ];
  for (const [name, options] of cases) {
    const isDenied = (error: unknown) =>
      error instanceof ConnectorError && error.code === "policy_denied";
    const onEvidence = () => {
      assert.fail(name);
    };
    await assert.rejects(simulate({ ...options, onEvidence }), isDenied, name);
  }
  const open = { ...dryRun(), extra: true } as MigrationReport;
  await assert.rejects(simulate({ report: open }), ConnectorError);
});
