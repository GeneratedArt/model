import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { DriveIndex, SyntheticDrive, sync } from "../../../packages/ingest-drive/src/index.ts";
import {
  Journal,
  authority,
  replay,
  type Event,
  type GrantRef,
  type Head,
} from "../src/journal.ts";
import { ARTIFACT_KINDS, restoreView, snapshotDigest, type Snapshot } from "../src/view.ts";
import { bindChunk, readChunk } from "../src/chunks.ts";
import { driveRights, memoryGrants } from "../src/ports.ts";

const AT = "2026-03-01T00:00:00.000Z";
const LATER = "2026-03-02T00:00:00.000Z";
const original: GrantRef = {
  subject: "source-a",
  revision: "revision-1",
  scope: "research",
  purpose: "index",
  decision: "approval-a",
};
const unrelated: GrantRef = { ...original, subject: "source-b", decision: "approval-b" };
const event = (epoch: number, ref: GrantRef, status: Event["status"] = "granted"): Event => ({
  ...ref,
  version: 1,
  project: "synthetic-project",
  epoch,
  effectiveAt: AT,
  expiresAt: null,
  status,
});

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "journal-test-"));
  const file = join(dir, "current.sqlite");
  let journal = Journal.initialize(file, "synthetic-project");
  let trusted: Head | null = journal.inspect().head;
  let access = authority(journal, () => trusted);
  t.after(() => {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    file,
    journal: () => journal,
    getHead: () => trusted,
    get: (at: string) => access(at),
    lose: () => {
      trusted = null;
    },
    apply: (next: Event) => {
      trusted = journal.append(next);
    },
    restart: () => {
      journal.close();
      journal = Journal.open(file, "synthetic-project");
      access = authority(journal, () => trusted);
    },
  };
}

const snapshot: Snapshot = {
  version: 1,
  project: "synthetic-project",
  artifacts: [
    { id: "original", kind: "source", purpose: "index", grants: [original], requires: [] },
    { id: "peer", kind: "source", purpose: "index", grants: [unrelated], requires: [] },
    ...ARTIFACT_KINDS.filter((kind) => kind !== "source").map((kind) => ({
      id: kind,
      kind,
      purpose: "index" as const,
      grants: [],
      requires: [["original"]],
    })),
    { id: "shared", kind: "chunk", purpose: "index", grants: [], requires: [["original", "peer"]] },
    {
      id: "joint",
      kind: "draft",
      purpose: "index",
      grants: [],
      requires: [["original"], ["peer"]],
    },
  ],
};

for (const kind of ARTIFACT_KINDS.filter((kind) => kind !== "source")) {
  test(`older ${kind} snapshot refuses access after withdrawal and two cold starts`, (t) => {
    const s = setup(t);
    s.apply(event(1, original));
    s.apply(event(2, unrelated));
    assert.equal(
      restoreView(snapshot, snapshotDigest(snapshot), s.get, AT).read(
        kind,
        "index",
        () => AT,
        () => "synthetic",
      ),
      "synthetic",
    );
    s.apply(event(3, { ...original, decision: "notice-a" }, "withdrawn"));
    for (let count = 0; count < 2; count++) {
      s.restart();
      const view = restoreView(snapshot, snapshotDigest(snapshot), s.get, AT);
      assert.equal(
        view.read(
          kind,
          "index",
          () => AT,
          () => assert.fail("loaded withdrawn bytes"),
        ),
        null,
      );
      assert.equal(
        view.read(
          "joint",
          "index",
          () => AT,
          () => assert.fail("loaded joint draft"),
        ),
        null,
      );
      assert.equal(
        view.read(
          "shared",
          "index",
          () => AT,
          () => "independently available",
        ),
        "independently available",
      );
      assert.deepEqual(view.report(AT, "index"), {
        epoch: 3,
        permitted: 2,
        quarantined: snapshot.artifacts.length - 2,
      });
    }
  });
}

test("uncommitted source removal does not appear after a crash", (t) => {
  const s = setup(t);
  s.apply(event(1, original));
  const pending = new DatabaseSync(s.file);
  pending.exec("BEGIN IMMEDIATE");
  pending
    .prepare("INSERT INTO journal_events VALUES (?, ?)")
    .run(2, JSON.stringify(event(2, original, "withdrawn")));
  pending.close();
  s.restart();
  assert.equal(s.get(AT).permission(original), "eligible");
  s.apply(event(2, original, "withdrawn"));
  assert.equal(s.get(AT).permission(original), "withdrawn");
});

test("idempotent delivery succeeds; conflicting, skipped and cross-project epochs fail", (t) => {
  const s = setup(t);
  const grant = event(1, original);
  s.apply(grant);
  const head = s.getHead();
  s.apply(grant);
  assert.deepEqual(s.getHead(), head);
  assert.throws(() => s.apply(event(1, unrelated)), /revocation_epoch_conflict/);
  assert.throws(() => s.apply(event(3, unrelated)), /revocation_history_discontinuity/);
  assert.throws(() => s.apply({ ...event(2, unrelated), project: "different" }), /discontinuity/);
  assert.throws(
    () => restoreView({ ...snapshot, project: "different" }, snapshotDigest(snapshot), s.get, AT),
    /invalid_revocation_snapshot/,
  );
  assert.deepEqual(s.getHead(), head);
});

test("trusted newer head refuses a stale yet intact journal", (t) => {
  const s = setup(t);
  s.apply(event(1, original));
  const stale = join(s.dir, "old.sqlite");
  copyFileSync(s.file, stale);
  s.apply(event(2, original, "withdrawn"));
  const older = Journal.open(stale, "synthetic-project");
  t.after(() => older.close());
  assert.throws(() => replay(older, s.getHead(), AT), /checkpoint_unavailable/);
  assert.throws(() => Journal.open(stale, "different"), /journal_unavailable/);
});

test("missing and damaged history block reads as unavailable", (t) => {
  const s = setup(t);
  assert.throws(() => Journal.open(join(s.dir, "lost.sqlite"), "synthetic-project"), /unavailable/);
  s.apply(event(1, original));
  s.lose();
  assert.throws(
    () => restoreView(snapshot, snapshotDigest(snapshot), s.get, AT),
    /checkpoint_unavailable/,
  );
  const damaged = new DatabaseSync(s.file);
  damaged.prepare("UPDATE journal_events SET body = ? WHERE epoch = 1").run("{}");
  damaged.close();
  assert.throws(() => Journal.open(s.file, "synthetic-project"), /journal_unavailable/);
});

test("late results are suppressed when withdrawal happens in flight", async (t) => {
  const s = setup(t);
  s.apply(event(1, original));
  const view = restoreView(snapshot, snapshotDigest(snapshot), s.get, AT);
  let deliver!: (value: string) => void;
  const inflight = view.complete(
    ["chunk"],
    "index",
    () => AT,
    () =>
      new Promise<string>((resolve) => {
        deliver = resolve;
      }),
  );
  s.apply(event(2, original, "withdrawn"));
  deliver("late synthetic excerpt");
  assert.equal(await inflight, null);
  assert.equal(
    await view.complete(
      [],
      "index",
      () => AT,
      () => Promise.resolve("unscoped"),
    ),
    null,
  );
});

test("pending writeback in a synchronous load is also suppressed", (t) => {
  const s = setup(t);
  s.apply(event(1, original));
  const view = restoreView(snapshot, snapshotDigest(snapshot), s.get, AT);
  assert.equal(
    view.read(
      "vector",
      "index",
      () => AT,
      () => {
        s.apply(event(2, original, "withdrawn"));
        return "stale vector";
      },
    ),
    null,
  );
});

test("reauthorization never restores the old decision, even for the same source revision", (t) => {
  const s = setup(t);
  s.apply(event(1, original));
  s.apply(event(2, { ...original, decision: "withdraw-a" }, "withdrawn"));
  assert.throws(() => s.apply(event(3, original, "reauthorized")), /invalid_grant_transition/);
  const reauthorized = { ...original, decision: "approval-a-new" };
  s.apply(event(3, reauthorized, "reauthorized"));
  assert.equal(s.get(AT).permission(reauthorized), "eligible");
  assert.equal(s.get(AT).permission(original), "superseded");
  assert.equal(
    restoreView(snapshot, snapshotDigest(snapshot), s.get, AT).read(
      "chunk",
      "index",
      () => AT,
      () => assert.fail(),
    ),
    null,
  );
});

test("supersession, unknown, partial dependencies and clock regression are distinct", (t) => {
  const s = setup(t);
  assert.equal(s.get(AT).permission(original), "unknown");
  s.apply(event(1, original));
  s.apply(event(2, { ...original, decision: "replaced-a" }, "superseded"));
  assert.equal(s.get(LATER).permission(original), "superseded");
  assert.throws(() => s.get(AT), /clock_regression/);
  const partial = { ...snapshot, artifacts: snapshot.artifacts.slice(2) };
  assert.throws(
    () => restoreView(partial, snapshotDigest(snapshot), s.get, LATER),
    /revocation_snapshot_digest/,
  );
  assert.throws(
    () => restoreView(partial, snapshotDigest(partial), s.get, LATER),
    /invalid_revocation_snapshot/,
  );
});

test("an old Drive cache handle is stale even when the file is reauthorized at the same revision", async (t) => {
  const s = setup(t);
  const drive = new SyntheticDrive(1);
  drive.put("root", null, "folder");
  drive.put("source-a", "root", "document", {
    sections: [{ kind: "text", tab: null, text: "Original hexagonal garden." }],
  });
  const doc = await drive.getFile("source-a");
  assert.ok(doc.revision);
  let grant = { ...original, revision: doc.revision };
  const lookup = (subject: string, revision: string, purpose: string) =>
    subject === grant.subject && revision === grant.revision && purpose === grant.purpose
      ? grant
      : null;
  const rights = driveRights(
    { decide: () => ({ outcome: "eligible", policyVersion: "fixture/1", validUntil: null }) },
    s.get,
    lookup,
  );
  s.apply(event(1, grant));
  const index = new DriveIndex(":memory:", () => new Date(AT));
  t.after(() => index.close());
  const options = { rights, rootId: "root", now: () => AT };
  await sync(index, drive, options);
  const [hit] = index.search("hexagonal", { rights, purpose: "index", at: AT });
  assert.ok(hit);
  const token = bindChunk(hit, grant, s.get, AT);
  assert.ok(token);
  assert.match(readChunk(index, token, rights, s.get, () => AT) ?? "", /hexagonal/);
  s.apply(event(2, { ...grant, decision: "withdraw-a" }, "withdrawn"));
  assert.equal(
    readChunk(index, token, rights, s.get, () => AT),
    null,
  );
  assert.deepEqual(index.search("hexagonal", { rights, purpose: "index", at: AT }), []);
  grant = { ...grant, decision: "new-approval-a" };
  s.apply(event(3, grant, "reauthorized"));
  assert.equal(
    readChunk(index, token, rights, s.get, () => AT),
    null,
  );
});

test("memory grants are checked for the exact revision and can map engineering to indexing", (t) => {
  const s = setup(t);
  s.apply(event(1, original));
  const port = memoryGrants(
    { permits: () => true },
    s.get,
    (id, revision, purpose) =>
      id === original.subject && revision === original.revision && purpose === "index"
        ? original
        : null,
    (purpose) => (purpose === "engineering" ? "index" : purpose),
  );
  const request = {
    sourceId: original.subject,
    sourceDigest: original.revision,
    purpose: "engineering",
    at: AT,
  };
  assert.equal(port.permits(request), true);
  assert.equal(port.permits({ ...request, sourceDigest: "unknown" }), false);
  s.apply(event(2, original, "withdrawn"));
  assert.equal(port.permits(request), false);
});

test("time passing between a job's read and completion invalidates an expired grant", async (t) => {
  const s = setup(t);
  s.apply({ ...event(1, original), expiresAt: LATER });
  const view = restoreView(snapshot, snapshotDigest(snapshot), s.get, AT);
  let current = AT;
  const result = await view.complete(
    ["draft"],
    "index",
    () => current,
    () => {
      current = LATER;
      return Promise.resolve("late synthetic draft");
    },
  );
  assert.equal(result, null);
  assert.equal(s.get(LATER).permission(original), "expired");
});

test("the persisted checkpoint blocks a cut-short append, then a witnessed retry completes it", async (t) => {
  const { Checkpoint, appendWitnessed } = await import("../src/checkpoint.ts");
  const s = setup(t);
  const witnessDir = join(s.dir, "trusted");
  const witness = new Checkpoint(witnessDir);
  witness.initialize(s.journal().inspect().head);
  appendWitnessed(s.journal(), witness, event(1, original));
  const withdraw = event(2, { ...original, decision: "fixture-withdraw" }, "withdrawn");
  s.journal().append(withdraw);
  const restartedWitness = new Checkpoint(witnessDir);
  const current = authority(s.journal(), () => restartedWitness.read());
  assert.throws(() => current(AT), /checkpoint_unavailable/);
  const next = appendWitnessed(s.journal(), restartedWitness, withdraw);
  assert.deepEqual(appendWitnessed(s.journal(), restartedWitness, withdraw), next);
  assert.equal(current(AT).permission(original), "withdrawn");
  assert.throws(() => restartedWitness.initialize(next), /initialization_refused/);
});

test("a longer journal cannot replace an already witnessed history with a fork", (t) => {
  const s = setup(t);
  const old = event(1, original);
  s.apply(old);
  s.apply(event(2, original, "withdrawn"));
  const observed = authority(s.journal(), () => s.journal().inspect().head);
  assert.equal(observed(AT).permission(original), "withdrawn");
  const alternate = Journal.initialize(join(s.dir, "fork.sqlite"), "synthetic-project");
  let fork: Head;
  try {
    alternate.append(old);
    alternate.append(event(2, unrelated));
    fork = alternate.append(event(3, { ...unrelated, revision: "another-revision" }));
  } finally {
    alternate.close();
  }
  const database = new DatabaseSync(s.file);
  try {
    database.exec("DELETE FROM journal_events WHERE epoch > 1");
    const insert = database.prepare("INSERT INTO journal_events VALUES (?, ?)");
    insert.run(2, JSON.stringify(event(2, unrelated)));
    insert.run(3, JSON.stringify(event(3, { ...unrelated, revision: "another-revision" })));
  } finally {
    database.close();
  }
  assert.equal(replay(s.journal(), fork, AT).permission(original), "eligible");
  assert.throws(() => observed(AT), /revocation_checkpoint_regression/u);
});
