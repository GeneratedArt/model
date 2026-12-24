import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  type Claim,
  type Decision,
  type Draft,
  type EvidenceRecord,
  parseJsonl,
  type Receipt,
  sealRecord,
  type Sha256,
  sha256,
} from "@generatedart/contracts";
import { DigestStore, RecordLog } from "@generatedart/evidence-store";
import {
  activeClaims,
  consume,
  copyToFolder,
  type Fault,
  folderBackup,
  type Head,
  hmacAuthenticator,
  plan,
  publish,
  push,
  remoteBackup,
  RemoteError,
  restore,
  type RestoreOptions,
  type Revocations,
  SimulatedRemote,
  type Source,
  SyncError,
} from "../src/index.ts";

const golden = parseJsonl(
  readFileSync(new URL("../../../packages/contracts/fixtures/valid/golden.jsonl", import.meta.url)),
);
const find = <N extends EvidenceRecord["schema"]>(name: N) => {
  const { digest: _, ...draft } = golden.find((r) => r.schema === name)!;
  return draft as unknown as Draft<Extract<EvidenceRecord, { schema: N }>>;
};
const NOW = "2026-02-01T00:00:00.000Z";
const day = (n: number) => `2026-01-0${n}T00:00:00.000Z`;

const claim = (name: string, overrides: Partial<Draft<Claim>> = {}) =>
  sealRecord<"Claim">({
    ...find("Claim"),
    id: `clm_${name}`,
    status: "approved",
    ...overrides,
  });
const decide = (
  target: Claim,
  verdict: Decision["verdict"] = "approve",
  overrides: Partial<Draft<Decision>> = {},
) =>
  sealRecord<"Decision">({
    ...find("Decision"),
    id: `dec_${target.id.slice(4)}-${verdict}`,
    kind: verdict === "revoke" ? "revocation" : "review",
    verdict,
    target: { digest: target.digest, authoredBy: "writer-1" },
    ...overrides,
  });
const receipt = (name: string, artifacts: string[], overrides: Partial<Draft<Receipt>> = {}) =>
  sealRecord<"Receipt">({
    ...find("Receipt"),
    id: `rcp_${name}`,
    patchDigest: null,
    artifacts: artifacts.map((content, i) => ({
      name: `file-${i}`,
      digest: sha256(content),
      byteLength: Buffer.byteLength(content),
    })),
    ...overrides,
  });

const kept = claim("kept");
const revoked = claim("revoked");
const later = claim("later");
const records: EvidenceRecord[] = [
  claim("versions", { statement: "First version." }),
  kept,
  decide(kept),
  revoked,
  decide(revoked),
  decide(revoked, "revoke", { createdAt: day(2) }),
  later,
  decide(later),
  receipt("render", ["render one", "render two"]),
];
const authenticator = hmacAuthenticator(Buffer.from("synthetic key for tests only"));
const active = (all: readonly EvidenceRecord[]) =>
  activeClaims(all, NOW)
    .map((c) => c.id)
    .sort();
const failsWith = (code: string) => (error: unknown) =>
  (error instanceof SyncError || error instanceof RemoteError) && error.code === code;

let dir: string;
let n = 0;
const fresh = () => join(dir, String(n++));
before(() => {
  dir = mkdtempSync(join(tmpdir(), "ga-sync-"));
});
after(() => {
  rmSync(dir, { recursive: true });
});

function source(overrides: Partial<Source> = {}, contents = ["render one", "render two"]): Source {
  const artifacts = new DigestStore(fresh());
  for (const content of contents) artifacts.put(Buffer.from(content));
  return { records, artifacts, maxClassification: "public", withdrawn: new Set(), ...overrides };
}

/** A remote whose credential and faults can be changed while it runs. */
function setup() {
  const control: { fault: Fault; expiresAt: string; mayWrite: boolean } = {
    fault: () => undefined,
    expiresAt: "2027-01-01T00:00:00.000Z",
    mayWrite: true,
  };
  const remote = new SimulatedRemote({
    now: () => NOW,
    access: () => ({ expiresAt: control.expiresAt, mayWrite: control.mayWrite }),
    fault: (...args) => {
      control.fault(...args);
    },
  });
  return { control, remote };
}
function sync(from: Source, remote: SimulatedRemote, trusted: Head | null = null): Head {
  push(from, remote);
  consume(remote);
  return publish(from, remote, authenticator, trusted);
}
const none: Revocations = { decisions: [], withdrawn: new Set() };
const options = (overrides: Partial<RestoreOptions> = {}): RestoreOptions => ({
  authenticator,
  trusted: null,
  revocations: none,
  ...overrides,
});
const readBack = (target: string) => new RecordLog(join(target, "records.jsonl")).read();
const count = (remote: SimulatedRemote, table: string) =>
  remote.query(`SELECT count(*) AS n FROM ${table}`)[0]!["n"];

describe("replication", () => {
  it("restores exactly the approved set, in the same order", () => {
    const { remote } = setup();
    const from = source();
    const head = sync(from, remote);
    const target = fresh();
    const result = restore(remoteBackup(remote), target, options({ trusted: head }));
    assert.deepEqual(readBack(target), records);
    assert.deepEqual(active(readBack(target)), ["clm_kept", "clm_later"]);
    assert.deepEqual(new DigestStore(join(target, "objects")).list(), from.artifacts.list());
    assert.deepEqual(
      [result.records, result.artifacts, result.withheld, result.unknown],
      [records.length, 2, 0, []],
    );
  });

  it("does nothing when nothing changed", () => {
    const { remote } = setup();
    const from = source();
    const head = sync(from, remote);
    const before = { ...remote.usage };
    assert.deepEqual(sync(from, remote, head), head);
    const { objectWrites, rowsWritten } = remote.usage;
    assert.deepEqual([objectWrites, rowsWritten], [before.objectWrites, before.rowsWritten]);
  });

  it("recovers from an interruption at every remote call", () => {
    const from = source();
    const clean = setup();
    let calls = 0;
    clean.control.fault = (_, when) => {
      if (when === "before") calls++;
    };
    const expected = sync(from, clean.remote);
    assert.ok(calls > 60, String(calls));

    for (const phase of ["before", "after"] as const) {
      for (let at = 1; at <= calls; at++) {
        const { control, remote } = setup();
        let seen = 0;
        control.fault = (operation, when) => {
          if (when === phase && ++seen === at) throw new RemoteError("unavailable", operation);
        };
        assert.throws(() => sync(from, remote), failsWith("unavailable"));
        // Everything in memory is lost. Only the remote and the local store survive.
        const where = `${phase} call ${at}`;
        assert.deepEqual(sync(from, remote), expected, where);
        assert.equal(count(remote, "admissions"), records.length + 2, where);
        assert.equal(count(remote, "checkpoints"), 1, where);
        assert.deepEqual(remote.deadLetters, [], where);
      }
    }
  });

  it("finishes an object whose metadata never arrived", () => {
    const { control, remote } = setup();
    const from = source();
    control.fault = (operation) => {
      if (operation === "db.batch") throw new RemoteError("unavailable", operation);
    };
    assert.throws(() => {
      push(from, remote);
    }, failsWith("unavailable"));
    assert.equal(remote.tamper.objects.size, 1);
    assert.equal(count(remote, "blobs"), 0);
    control.fault = () => undefined;
    assert.throws(() => publish(from, remote, authenticator, null), failsWith("not_admitted"));
    sync(from, remote);
    assert.equal(count(remote, "admissions"), records.length + 2);
  });

  it("admits a blob once however often its message arrives", () => {
    const { remote } = setup();
    const from = source();
    push(from, remote);
    push(from, remote);
    for (const { digest } of plan(from).blobs) remote.send(digest);
    consume(remote);
    for (const { digest } of plan(from).blobs) remote.send(digest);
    consume(remote);
    assert.equal(count(remote, "admissions"), records.length + 2);
    assert.deepEqual(remote.deadLetters, []);
  });

  it("recovers from a lost queue", () => {
    const { remote } = setup();
    const from = source();
    push(from, remote);
    remote.tamper.loseQueue();
    consume(remote);
    assert.throws(() => publish(from, remote, authenticator, null), failsWith("not_admitted"));
    sync(from, remote);
  });

  it("sends a damaged upload to the dead letters, and a second push repairs it", () => {
    const { remote } = setup();
    const from = source();
    push(from, remote);
    const [key] = remote.tamper.objects.keys();
    remote.tamper.objects.set(key!, Buffer.from("damaged"));
    consume(remote);
    assert.equal(remote.deadLetters.length, 1);
    assert.equal(count(remote, "admissions"), records.length + 1);
    assert.throws(() => publish(from, remote, authenticator, null), failsWith("not_admitted"));
    sync(from, remote);
    assert.equal(count(remote, "admissions"), records.length + 2);
  });

  it("repairs damage found after admission only when asked to verify", () => {
    const { remote } = setup();
    const from = source();
    sync(from, remote);
    const [damaged, missing] = remote.tamper.objects.keys();
    remote.tamper.objects.set(damaged!, Buffer.from("damaged"));
    remote.tamper.objects.delete(missing!);
    push(from, remote);
    assert.throws(
      () => restore(remoteBackup(remote), fresh(), options()),
      (error) =>
        error instanceof SyncError && error.code === "damaged" && error.digests.length === 2,
    );
    push(from, remote, { verify: true });
    restore(remoteBackup(remote), fresh(), options());
    assert.equal(count(remote, "admissions"), records.length + 2);
  });

  it("stops when the credential expires and continues with a new one", () => {
    const { control, remote } = setup();
    const from = source();
    let calls = 0;
    control.fault = () => {
      if (++calls === 21) control.expiresAt = NOW;
    };
    assert.throws(() => sync(from, remote), failsWith("access_expired"));
    assert.throws(() => remoteBackup(remote).latest(), failsWith("access_expired"));
    control.expiresAt = "2027-01-01T00:00:00.000Z";
    control.mayWrite = false;
    assert.throws(() => sync(from, remote), failsWith("access_denied"));
    control.mayWrite = true;
    sync(from, remote);
    assert.equal(count(remote, "admissions"), records.length + 2);
    control.mayWrite = false;
    restore(remoteBackup(remote), fresh(), options());
  });

  it("lets one of two writers publish and tells the other", () => {
    const { control, remote } = setup();
    const from = source();
    push(from, remote);
    consume(remote);
    const extra = source({ records: [...records, claim("extra")] });
    push(extra, remote);
    consume(remote);
    let raced = false;
    control.fault = (operation, when) => {
      if (raced || operation !== "db.batch" || when !== "before") return;
      raced = true;
      publish(extra, remote, authenticator, null);
    };
    assert.throws(
      () => publish(from, remote, authenticator, null),
      failsWith("checkpoint_conflict"),
    );
    assert.equal(count(remote, "checkpoints"), 1);
  });
});

describe("the simulated object store", () => {
  it("writes only when the condition still holds", () => {
    const { remote } = setup();
    const [one, two, three] = ["one", "two", "three"].map((text) => Buffer.from(text));
    assert.equal(remote.put("k", one!), true);
    assert.equal(remote.put("k", two!), false);
    assert.equal(remote.put("k", three!, two), false);
    assert.deepEqual(Buffer.from(remote.get("k")!), one);
    assert.equal(remote.put("k", two!, one), true);
    assert.equal(remote.put("absent", two!, one), false);
  });
});

describe("what may leave the machine", () => {
  const secret = { classification: "private" } as const;

  it("withholds restricted records, and artifacts nobody vouches for", () => {
    const contents = ["shared", "secret", "both", "unnamed"];
    const from = source(
      {
        records: [
          receipt("open", ["shared", "both"]),
          receipt("closed", ["secret", "both"], secret),
        ],
      },
      contents,
    );
    const { blobs, withheld } = plan(from);
    assert.deepEqual(
      blobs.filter((b) => b.kind === "artifact").map((b) => b.digest),
      [sha256("shared")],
    );
    assert.equal(withheld, 4);
  });

  it("never lets a withheld record change what the rest means", () => {
    const old = claim("edited", { statement: "Superseded." });
    const edited = claim("edited", { statement: "Current.", ...secret });
    const from = source({
      records: [
        old,
        decide(old),
        edited,
        revoked,
        decide(revoked),
        decide(revoked, "revoke", secret),
      ],
    });
    assert.deepEqual(active(from.records), []);
    const { remote } = setup();
    sync(from, remote);
    const target = fresh();
    const { withheld } = restore(remoteBackup(remote), target, options());
    assert.deepEqual(active(readBack(target)), []);
    assert.equal(withheld, 6);
  });
});

describe("restoring", () => {
  const revocation = decide(later, "revoke", { createdAt: day(3) });

  it("reapplies revocations made after the backup", () => {
    const { remote } = setup();
    const head = sync(source(), remote);
    const withdrawn = new Set([sha256("render two")]);
    const target = fresh();
    const result = restore(
      remoteBackup(remote),
      target,
      options({ trusted: head, revocations: { decisions: [revocation], withdrawn } }),
    );
    assert.deepEqual(active(readBack(target)), ["clm_kept"]);
    assert.deepEqual(new DigestStore(join(target, "objects")).list(), [sha256("render one")]);
    assert.deepEqual([result.revoked, result.artifacts, result.unknown], [1, 1, []]);
  });

  it("COUNTEREXAMPLE: an authentic but old backup revives a revoked claim", () => {
    const { remote } = setup();
    const from = source();
    sync(from, remote);
    const revokedLater = source({ records: [...records, revocation] });
    const head = sync(revokedLater, remote);
    assert.equal(head.seq, 2);
    // Whoever controls the remote drops the newest checkpoint. Every digest and proof is valid.
    remote.tamper.execute("DELETE FROM checkpoints WHERE seq = 2");

    const fooled = fresh();
    const blind = options({ revocations: null });
    const { unknown } = restore(remoteBackup(remote), fooled, blind);
    assert.deepEqual(active(readBack(fooled)), ["clm_kept", "clm_later"]);
    assert.deepEqual(unknown, ["freshness", "later_revocations"]);

    // Either piece of local knowledge is enough to prevent it.
    assert.throws(
      () => restore(remoteBackup(remote), fresh(), options({ trusted: head })),
      failsWith("stale_backup"),
    );
    const informed = fresh();
    const decisions = { decisions: [revocation], withdrawn: new Set<Sha256>() };
    restore(remoteBackup(remote), informed, options({ revocations: decisions }));
    assert.deepEqual(active(readBack(informed)), ["clm_kept"]);
    assert.throws(() => sync(revokedLater, remote, head), failsWith("stale_backup"));
  });

  it("rejects a checkpoint that is not ours", () => {
    const { remote } = setup();
    const head = sync(source(), remote);
    const stranger = options({ authenticator: hmacAuthenticator(Buffer.from("other")) });
    assert.throws(
      () => restore(remoteBackup(remote), fresh(), stranger),
      failsWith("unauthenticated"),
    );
    const forked: Head = { seq: head.seq, digest: sha256("another") };
    assert.throws(
      () => restore(remoteBackup(remote), fresh(), options({ trusted: forked })),
      failsWith("checkpoint_conflict"),
    );
    const [key, body] = [...remote.tamper.objects].find(([k]) => k.startsWith("checkpoints/"))!;
    const edited = Buffer.from(body).toString().replace('"withheld":0', '"withheld":1');
    remote.tamper.objects.set(key, Buffer.from(edited));
    assert.throws(
      () => restore(remoteBackup(remote), fresh(), options()),
      failsWith("unauthenticated"),
    );
    remote.tamper.execute("DELETE FROM checkpoints");
    assert.throws(
      () => restore(remoteBackup(remote), fresh(), options()),
      failsWith("no_checkpoint"),
    );
  });

  it("refuses an authentic checkpoint of an unknown version", () => {
    const bytes = Buffer.from('{"format":"generatedart:evidence-checkpoint","version":2}');
    const backup = {
      latest: () => ({ bytes, proof: authenticator.prove(bytes) }),
      read: () => null,
    };
    assert.throws(() => restore(backup, fresh(), options()), failsWith("unsupported_checkpoint"));
  });

  it("continues after an interruption and never leaves a partial log", () => {
    const { control, remote } = setup();
    sync(source(), remote);
    const target = fresh();
    let reads = 0;
    control.fault = (operation) => {
      if (operation === "object.get" && ++reads > 5) {
        throw new RemoteError("unavailable", operation);
      }
    };
    assert.throws(() => restore(remoteBackup(remote), target, options()), failsWith("unavailable"));
    assert.throws(() => readFileSync(join(target, "records.jsonl")), /ENOENT/);
    control.fault = () => undefined;
    restore(remoteBackup(remote), target, options());
    assert.deepEqual(readBack(target), records);
    assert.throws(
      () => restore(remoteBackup(remote), target, options()),
      failsWith("target_not_empty"),
    );
  });
});

describe("withdrawn artifacts", () => {
  const digest = sha256("render two");
  const withdrawing = () => source({ withdrawn: new Set([digest]) });
  const held = (remote: SimulatedRemote) => remote.tamper.objects.has(`blobs/${digest.slice(7)}`);

  it("removes the remote copy and ignores a late message", () => {
    const { remote } = setup();
    push(source(), remote);
    push(withdrawing(), remote);
    consume(remote);
    remote.send(digest);
    consume(remote);
    assert.equal(held(remote), false);
    assert.equal(count(remote, "admissions"), records.length + 1);
    assert.deepEqual(remote.deadLetters, [], "a withdrawn artifact is not a failure");
    const head = publish(withdrawing(), remote, authenticator, null);
    const target = fresh();
    restore(remoteBackup(remote), target, options({ trusted: head }));
    assert.equal(new DigestStore(join(target, "objects")).verify(digest), false);
  });

  it("is not undone by a slower push, whenever the withdrawal lands", () => {
    const { control, remote: probe } = setup();
    let calls = 0;
    control.fault = () => {
      calls++;
    };
    push(source(), probe);
    for (let at = 1; at <= calls; at++) {
      const { control, remote } = setup();
      let seen = 0;
      control.fault = () => {
        if (++seen === at) push(withdrawing(), remote);
      };
      push(source(), remote);
      control.fault = () => undefined;
      consume(remote);
      const [row] = remote.query("SELECT state FROM blobs WHERE digest = ?", digest);
      assert.equal(row?.["state"], "withdrawn", `call ${at}`);
      assert.throws(
        () => publish(source(), remote, authenticator, null),
        failsWith("not_admitted"),
      );
      sync(withdrawing(), remote);
      assert.equal(held(remote), false);
    }
  });

  it("removes a copy that an interrupted restore left behind", () => {
    const { control, remote } = setup();
    sync(source(), remote);
    const target = fresh();
    let reads = 0;
    control.fault = (operation) => {
      if (operation === "object.get" && ++reads > 6) {
        throw new RemoteError("unavailable", operation);
      }
    };
    assert.throws(() => restore(remoteBackup(remote), target, options()), failsWith("unavailable"));
    control.fault = () => undefined;
    const objects = new DigestStore(join(target, "objects"));
    const copied = objects.list();
    assert.ok(copied.length > 0);
    const revocations = { decisions: [], withdrawn: new Set(copied) };
    restore(remoteBackup(remote), target, options({ revocations }));
    assert.ok(copied.every((d) => !objects.verify(d)));
  });
});

describe("a second local folder", () => {
  it("restores the same store without a remote", () => {
    const from = source();
    const folder = fresh();
    const head = copyToFolder(from, folder, authenticator, null, NOW);
    assert.deepEqual(copyToFolder(from, folder, authenticator, head, NOW), head);
    const target = fresh();
    restore(folderBackup(folder), target, options({ trusted: head }));
    assert.deepEqual(readBack(target), records);
    assert.deepEqual(new DigestStore(join(target, "objects")).list(), from.artifacts.list());
  });

  it("detects damage, repairs it on the next copy and removes withdrawn artifacts", () => {
    const from = source();
    const folder = fresh();
    copyToFolder(from, folder, authenticator, null, NOW);
    const digest = sha256("render two");
    const path = join(folder, "objects", digest.slice(7, 9), digest.slice(9));
    writeFileSync(path, "damaged");
    assert.throws(() => restore(folderBackup(folder), fresh(), options()), failsWith("damaged"));
    copyToFolder(from, folder, authenticator, null, NOW);
    restore(folderBackup(folder), fresh(), options());
    const head = copyToFolder(
      { ...from, withdrawn: new Set([digest]) },
      folder,
      authenticator,
      null,
      NOW,
    );
    assert.equal(head.seq, 2);
    assert.throws(() => readFileSync(path), /ENOENT/);
  });

  it("refuses an older folder than the one last written", () => {
    const folder = fresh();
    mkdirSync(folder);
    const trusted = { seq: 1, digest: sha256("x") };
    assert.throws(
      () => copyToFolder(source(), folder, authenticator, trusted, NOW),
      failsWith("stale_backup"),
    );
  });
});

describe("active claims", () => {
  it("needs a current, approved, unexpired and unrevoked version", () => {
    const one = claim("one", { statement: "One." });
    const two = claim("one", { statement: "Two." });
    const ids = (...all: EvidenceRecord[]) => active(all).length;
    assert.equal(ids(one), 0, "status alone is not approval");
    assert.equal(ids(one, decide(one)), 1);
    assert.equal(ids(one, decide(one), two), 0, "a new version needs a new decision");
    assert.equal(ids(one, decide(one, "approve", { expiresAt: day(5) })), 0);
    const expired = claim("one", { expiresAt: day(5) });
    assert.equal(ids(expired, decide(expired)), 0);
    const revoke = decide(one, "revoke");
    const again = decide(one, "approve", { createdAt: day(9) });
    assert.equal(ids(one, revoke, again), 0, "a revoked digest stays revoked");
    const reject = decide(one, "reject");
    assert.equal(ids(one, reject, decide(one)), 0, "a tie is not approval");
    assert.equal(ids(one, reject, again), 1);
    const received = claim("one", { status: "received" });
    assert.equal(ids(received, decide(received)), 0);
  });
});
