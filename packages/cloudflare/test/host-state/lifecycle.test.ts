import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { canonicalize, sha256 } from "@generatedart/contracts";
import { PlanJournal, planDigest, planRef, type Plan } from "../../src/change/planner/index.ts";
import { fixtureContext } from "../../src/core/fixtures/index.ts";
import { planStatus } from "../../src/host-state/index.ts";

const sample = (
  JSON.parse(
    readFileSync(new URL("../change/planner/examples.v1.json", import.meta.url), "utf8"),
  ) as { plan: Plan }
).plan;
const epoch = Date.parse(sample.createdAt);
const expires = Date.parse(sample.expiresAt);
const make = (updates: Partial<Plan> = {}) => {
  const { digest: _, ...body } = { ...sample, ...updates };
  return { ...body, digest: planDigest(body) };
};
const refOf = (journal: PlanJournal, plan: Plan) => journal.save(plan, epoch);
const statusOf = (journal: PlanJournal, ref: string) => {
  const stored = journal.load(sample.projectKey, ref);
  assert.ok(stored);
  return stored;
};

void test("an identical request reuses its plan while a changed request key and expired draft fail closed", () => {
  const journal = new PlanJournal(":memory:", { capacity: 4, perPrincipal: 2, tombstoneMs: 100 });
  try {
    const ref = refOf(journal, sample);
    assert.equal(
      journal.save(make({ createdAt: new Date(epoch + 1).toISOString() }), epoch + 1),
      ref,
    );
    assert.throws(() => refOf(journal, make({ policyRevision: "other" })), { code: "conflict" });
    refOf(journal, make({ requestId: "another_request" }));
    assert.throws(() => refOf(journal, make({ requestId: "third_request" })), { code: "conflict" });
    assert.equal(journal.prune(expires), 2);
    assert.equal(journal.load(sample.projectKey, ref), null);
    assert.throws(
      () => journal.save(make({ expiresAt: new Date(expires + 1000).toISOString() }), expires + 1),
      { code: "stale_state" },
    );
    assert.equal(journal.prune(expires + 100), 0);
    assert.ok(
      journal.save(
        make({
          requestId: "fresh_request",
          createdAt: new Date(expires + 100).toISOString(),
          expiresAt: new Date(expires + 1000).toISOString(),
        }),
        expires + 100,
      ),
    );
  } finally {
    journal.close();
  }
});

void test("restart preserves unresolved receipts and fenced locks at quota", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "generatedart-ops-journal-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const file = join(root, "plans.sqlite");
  const limits = { capacity: 4, perPrincipal: 2 };
  const [first, writer] = [new PlanJournal(file, limits), new PlanJournal(file, limits)];
  try {
    const attempts = await Promise.all(
      Array.from({ length: 64 }, (_, n) =>
        Promise.resolve().then(() => refOf(n % 2 === 0 ? first : writer, sample)),
      ),
    );
    assert.equal(new Set(attempts).size, 1);
    const ref = attempts[0];
    assert.ok(ref);
    const snapshot = statusOf(first, ref);
    const lease = first.acquire(snapshot, ["fixture-resource"], epoch, epoch + 10);
    assert.throws(() => writer.acquire(snapshot, ["fixture-resource"], epoch, epoch + 10), {
      code: "conflict",
    });
    first.append(lease, epoch + 1, { kind: "approval", approvalRef: "apr_fixture" });
    first.append(lease, epoch + 2, {
      kind: "intent",
      step: sample.steps[0]?.id ?? "missing",
      before: null,
      operationVersion: 1,
    });
    first.finish(lease, epoch + 3, "unknown", "manual reconciliation required");
    assert.throws(() => writer.acquire(snapshot, ["fixture-resource"], epoch + 10, epoch + 100), {
      code: "conflict",
    });
    const other = refOf(writer, make({ requestId: "second_request" }));
    assert.throws(
      () => writer.acquire(statusOf(writer, other), ["fixture-resource"], epoch + 10, epoch + 100),
      { code: "conflict" },
    );
    assert.throws(() => refOf(writer, make({ requestId: "quota_conflict" })), { code: "conflict" });
    assert.equal(writer.prune(expires + 1), 1);
    assert.equal(statusOf(writer, ref).events.filter(({ kind }) => kind === "intent").length, 1);
  } finally {
    first.close();
    writer.close();
  }
  const reopened = new PlanJournal(file, limits);
  try {
    const ref = planRef(sample.digest);
    const old = statusOf(reopened, ref);
    assert.equal(old.status, "unknown");
    const lease = reopened.acquire(old, ["fixture-resource"], expires + 2, expires + 100);
    reopened.finish(lease, expires + 3, "unknown", "manual reconciliation required");
    assert.equal(statusOf(reopened, ref).revision, old.revision);
    const planner = {
      manifestDigest: sha256("a different operation version"),
      authorize: () =>
        Promise.resolve({
          allowed: true,
          reason: "fixture",
          policyRevision: sample.policyRevision,
          grantRevision: sample.grantRevision,
        }),
    };
    const context = fixtureContext({
      projectKey: sample.projectKey,
      principalId: sample.requestedBy,
      environment: sample.environment,
    });
    const view = await planStatus(
      { journal: reopened, planner, clock: { now: () => expires + 4 } },
      context,
      ref,
    );
    assert.equal(view.state, "unknown");
    assert.equal(view.needsReconciliation, true);
    assert.equal(view.plannedManifest, sample.manifestDigest);
    assert.notEqual(view.currentManifest, view.plannedManifest);
    assert.doesNotMatch(JSON.stringify(view), /apr_fixture|desiredSpec/);
    const other = fixtureContext({ ...context, principalId: "agent:sibling" });
    await assert.rejects(
      planStatus({ journal: reopened, planner, clock: { now: () => expires + 4 } }, other, ref),
      { code: "not_found" },
    );
  } finally {
    reopened.close();
  }
});

void test("a v1 journal upgrades without rewriting events or clearing a committed attempt", (t) => {
  const root = mkdtempSync(join(tmpdir(), "generatedart-ops-legacy-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const file = join(root, "plans.sqlite");
  const db = new DatabaseSync(file);
  const ref = planRef(sample.digest);
  const event = { at: epoch, kind: "status", status: "unknown", reason: "held" };
  try {
    db.exec(`CREATE TABLE plans (ref TEXT PRIMARY KEY, project TEXT NOT NULL, status TEXT NOT NULL, body TEXT NOT NULL) STRICT;
      CREATE TABLE events (ref TEXT NOT NULL REFERENCES plans, seq INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (ref, seq)) STRICT;
      CREATE TABLE locks (resource TEXT PRIMARY KEY, ref TEXT NOT NULL REFERENCES plans) STRICT;
      CREATE TABLE leases (ref TEXT PRIMARY KEY REFERENCES plans, fence INTEGER NOT NULL, until INTEGER NOT NULL) STRICT;
      CREATE TABLE fences (fence INTEGER PRIMARY KEY AUTOINCREMENT) STRICT;
      PRAGMA user_version=1;`);
    db.prepare("INSERT INTO plans VALUES (?, ?, 'unknown', ?)").run(
      ref,
      sample.projectKey,
      canonicalize(sample),
    );
    db.prepare("INSERT INTO events VALUES (?, 1, ?)").run(ref, canonicalize(event));
    db.prepare("INSERT INTO locks VALUES ('fixture-resource', ?)").run(ref);
    db.exec("INSERT INTO fences (fence) VALUES (9)");
  } finally {
    db.close();
  }
  const journal = new PlanJournal(file);
  try {
    assert.deepEqual(statusOf(journal, ref).events, [event]);
    assert.equal(journal.prune(expires + 1), 0);
    assert.equal(
      journal.acquire(statusOf(journal, ref), ["fixture-resource"], expires, expires + 1).fence,
      10,
    );
  } finally {
    journal.close();
  }
});
