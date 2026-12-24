import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  type Claim,
  JsonlError,
  type Decision,
  type Draft,
  type EvidenceRecord,
  parseJsonl,
  type Receipt,
  sealRecord,
  serializeJsonl,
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
  requireRestorable,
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

/** What every claim here rests on. */
const origin = sealRecord<"SourceRef">(find("SourceRef"));
const kept = claim("kept");
const revoked = claim("revoked");
const later = claim("later");
const records: EvidenceRecord[] = [
  origin,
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
const authenticator = hmacAuthenticator(Buffer.from("synthetic key for these tests only"));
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
  return publish(from, remote, authenticator, { trusted });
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
    assert.throws(
      () => publish(from, remote, authenticator, { trusted: null }),
      failsWith("not_admitted"),
    );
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
    assert.throws(
      () => publish(from, remote, authenticator, { trusted: null }),
      failsWith("not_admitted"),
    );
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
    assert.throws(
      () => publish(from, remote, authenticator, { trusted: null }),
      failsWith("not_admitted"),
    );
    sync(from, remote);
    assert.equal(count(remote, "admissions"), records.length + 2);
  });

  it("turns bytes that are no record into a dead letter", () => {
    const { remote } = setup();
    for (const text of ["not a record\n", serializeJsonl([kept, revoked]), ""]) {
      const bytes = Buffer.from(text);
      const d = sha256(bytes);
      remote.put(`blobs/${d.slice(7)}`, bytes);
      remote.batch([
        "INSERT INTO blobs (digest, kind, byte_length, state) VALUES (?, 'record', ?, 'pending')",
        d,
        bytes.byteLength,
      ]);
      remote.send(d);
    }
    consume(remote);
    assert.equal(count(remote, "admissions"), 0);
    assert.equal(remote.deadLetters.length, 3);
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
      publish(extra, remote, authenticator, { trusted: null });
    };
    assert.throws(
      () => publish(from, remote, authenticator, { trusted: null }),
      failsWith("checkpoint_conflict"),
    );
    assert.equal(count(remote, "checkpoints"), 1);
  });
});

describe("a writer with other records", () => {
  const revocation = decide(later, "revoke", { createdAt: day(3) });
  const knowing = () => source({ records: [...records, revocation] });

  it("cannot undo a revocation it never saw", () => {
    const { remote } = setup();
    const first = sync(source(), remote);
    sync(knowing(), remote, first);
    const stale = source({ records: [...records, claim("extra")] });
    for (const trusted of [first, null]) {
      assert.throws(() => sync(stale, remote, trusted), failsWith("checkpoint_conflict"));
    }
    const folder = fresh();
    const head = copyToFolder(source(), folder, authenticator, { trusted: null }, NOW);
    copyToFolder(knowing(), folder, authenticator, { trusted: head }, NOW);
    assert.throws(
      () => copyToFolder(stale, folder, authenticator, { trusted: head }, NOW),
      failsWith("checkpoint_conflict"),
    );
  });

  it("refuses a source with a record listed twice or an older version after a newer one", () => {
    const at = (day: number, status: Claim["status"]) =>
      claim("two", { status, createdAt: `2026-01-0${day}T00:00:00.000Z` });
    const old = at(1, "approved");
    const known = [origin, at(2, "revoked")];
    const { remote } = setup();
    const trusted = sync(source({ records: known }), remote);
    // The backup never saw the old version, so comparing it with the backup shows nothing.
    for (const wrong of [
      [...known, old, decide(old)],
      [...known, at(2, "approved")],
      [...known, origin],
    ]) {
      assert.throws(
        () => sync(source({ records: wrong }), remote, trusted),
        failsWith("invalid_source"),
      );
    }
  });

  it("activates a claim only on a review or an admission", () => {
    const kinds = ["review", "admission", "policy", "promotion"] as const;
    const approving = kinds.filter((kind) => {
      const one = claim("kind");
      return active([origin, one, decide(one, "approve", { kind })]).includes("clm_kind");
    });
    assert.deepEqual(approving, ["review", "admission"]);
    const one = claim("kind");
    const later = { kind: "policy", createdAt: "2026-05-01T00:00:00.000Z" } as const;
    assert.deepEqual(active([origin, one, decide(one), decide(one, "reject", later)]), []);
  });

  it("cannot drop or reorder records even if it trusts the last checkpoint", () => {
    const full = [...records, revocation];
    const old = claim("two", { statement: "Old." });
    const status = "received";
    const current = claim("two", { statement: "Current.", status, createdAt: day(3) });
    const versions = [origin, old, decide(old), current];
    for (const [before, after, code] of [
      [full, records, "checkpoint_conflict"],
      [versions, [origin, decide(old), old, current], "checkpoint_conflict"],
      [versions, [origin, current, old, decide(old)], "invalid_source"],
    ] as const) {
      const { remote } = setup();
      const folder = fresh();
      const trusted = sync(source({ records: before }), remote);
      copyToFolder(source({ records: before }), folder, authenticator, { trusted: null }, NOW);
      const changed = source({ records: after });
      assert.throws(() => sync(changed, remote, trusted), failsWith(code));
      assert.throws(
        () => copyToFolder(changed, folder, authenticator, { trusted }, NOW),
        failsWith(code),
      );
      const target = fresh();
      restore(remoteBackup(remote), target, options({ trusted }));
      assert.deepEqual(active(readBack(target)), active(before));
    }
    // The point of the order: these are the same records.
    assert.notDeepEqual(active([origin, current, old, decide(old)]), active(versions));
  });

  it("may continue from a checkpoint whose head it lost, if it has all its records", () => {
    const { remote } = setup();
    const first = sync(source(), remote);
    sync(knowing(), remote, first);
    const more = source({ records: [...records, revocation, claim("extra")] });
    assert.equal(sync(more, remote, first).seq, 3);
  });

  it("may restrict a record later if it trusts exactly the last checkpoint", () => {
    const { remote } = setup();
    const head = sync(source(), remote);
    const restricted = source({
      records: [
        ...records,
        claim("kept", { classification: "private", statement: "Now private.", createdAt: day(3) }),
      ],
    });
    assert.throws(() => sync(restricted, remote), failsWith("checkpoint_conflict"));
    assert.equal(sync(restricted, remote, head).seq, 2);
  });
});

describe("repair", () => {
  const rebuild = (remote: SimulatedRemote, trusted: Head | null) => {
    push(source(), remote, { verify: true });
    consume(remote);
    return publish(source(), remote, authenticator, { trusted, rebuild: true });
  };

  it("replaces a checkpoint that is damaged, missing or rolled back, only when asked", () => {
    const damage: ((remote: SimulatedRemote, key: string) => void)[] = [
      (remote, key) => remote.tamper.objects.set(key, Buffer.from("damaged")),
      (remote, key) => remote.tamper.objects.delete(key),
      (remote) => {
        remote.tamper.execute("DELETE FROM checkpoints");
      },
    ];
    for (const [i, harm] of damage.entries()) {
      const { remote } = setup();
      const head = sync(source(), remote);
      harm(remote, `checkpoints/${head.digest.slice(7)}`);
      assert.throws(() => sync(source(), remote, head), SyncError, String(i));
      const next = rebuild(remote, head);
      assert.equal(next.seq, 2);
      restore(remoteBackup(remote), fresh(), options({ trusted: next }));
      // Without the head, the number still passes whatever the backup used.
      const { remote: other } = setup();
      const lost = sync(source(), other);
      other.tamper.objects.delete(`checkpoints/${lost.digest.slice(7)}`);
      assert.equal(rebuild(other, null).seq, 2);
    }
  });

  it("reports and rebuilds an unreadable folder checkpoint", () => {
    const folder = fresh();
    const head = copyToFolder(source(), folder, authenticator, { trusted: null }, NOW);
    const path = join(folder, "checkpoint.json");
    writeFileSync(path, readFileSync(path, "utf8").slice(0, 50));
    const copy = (rebuild: boolean) =>
      copyToFolder(source(), folder, authenticator, { trusted: head, rebuild }, NOW);
    assert.throws(() => copy(false), failsWith("damaged"));
    const next = copy(true);
    assert.equal(next.seq, 2);
    restore(folderBackup(folder), fresh(), options({ trusted: next }));
  });

  it("accepts a repair that someone else finished first", () => {
    const { control, remote } = setup();
    sync(source(), remote);
    const [key, bytes] = [...remote.tamper.objects][0]!;
    remote.tamper.objects.set(key, Buffer.from("damaged"));
    let puts = 0;
    control.fault = (operation, when) => {
      // Between reading the damaged copy and replacing it.
      if (operation === "object.put" && when === "before" && ++puts === 2) {
        remote.tamper.objects.set(key, bytes);
      }
    };
    push(source(), remote, { verify: true });
    assert.deepEqual(remote.tamper.objects.get(key), bytes);
  });

  it("does not send or silently drop an artifact the local store damaged or lost", () => {
    const { remote } = setup();
    const from = source();
    const head = sync(from, remote);
    const digest = sha256("render two");
    from.artifacts.delete(digest);
    assert.throws(
      () => sync(from, remote, head),
      (error) =>
        error instanceof SyncError &&
        error.code === "missing_locally" &&
        error.digests.includes(digest),
    );
    const wrong = {
      list: () => [digest],
      get: () => Buffer.from("other"),
    } as unknown as DigestStore;
    const empty = setup().remote;
    assert.throws(() => {
      push(source({ artifacts: wrong }), empty);
    }, failsWith("digest_mismatch"));
    assert.equal(count(empty, "blobs"), records.length);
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
    const edited = claim("edited", { statement: "Current.", createdAt: day(3), ...secret });
    const from = source({
      records: [
        origin,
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
    assert.equal(withheld, 8, "every record but the source, and both artifacts");
  });

  it("withholds what refers to a withheld record, however far away", () => {
    const hidden = claim("hidden", secret);
    const quoting = claim("quoting", {
      provenance: { ...find("Claim").provenance, derivedFrom: [hidden.digest] },
    });
    const from = source({
      records: [origin, hidden, decide(hidden), quoting, decide(quoting), kept, decide(kept)],
    });
    const { blobs } = plan(from);
    assert.equal(blobs.length, 3);
    const leaked = blobs.map((b) => Buffer.from(b.bytes()).toString()).join();
    assert.ok(!leaked.includes(hidden.digest) && !leaked.includes(quoting.digest));
  });

  it("withholds an artifact that a withheld record names anywhere", () => {
    const naming = claim("naming", {
      ...secret,
      provenance: { ...find("Claim").provenance, derivedFrom: [sha256("render one")] },
    });
    const { blobs, withheld } = plan(source({ records: [...records, naming] }));
    const sent = blobs.filter((b) => b.kind === "artifact").map((b) => b.digest);
    assert.deepEqual([sent, withheld], [[sha256("render two")], 2]);
  });

  it("sends what a withheld record only refers to", () => {
    const hidden = claim("hidden", secret);
    const onOrigin = decide(kept, "approve", {
      id: "dec_on-origin",
      target: { digest: origin.digest, authoredBy: "writer-1" },
    });
    const { blobs } = plan(source({ records: [origin, onOrigin, hidden, kept] }, []));
    assert.equal(blobs.length, 3, "the source of the hidden claim is public");
  });

  it("follows a long chain of references", () => {
    const chain: EvidenceRecord[] = [origin, claim("start", secret)];
    for (let i = 0; i < 6000; i++) {
      const derivedFrom = [chain.at(-1)!.digest];
      chain.push(claim(`chain-${i}`, { provenance: { ...find("Claim").provenance, derivedFrom } }));
    }
    // Newest first is the worst order for a scan that repeats. That took minutes.
    const { blobs } = plan(source({ records: chain.toReversed() }, []));
    assert.equal(blobs.length, 1);
  });

  it("withholds a claim whose source is restricted or not here", () => {
    const { digest: _, ...draft } = origin;
    const closed = sealRecord<"SourceRef">({ ...draft, ...secret });
    const citing = claim("citing", {
      evidence: [{ sourceId: closed.id, sourceDigest: closed.digest }],
    });
    for (const all of [
      [closed, citing, decide(citing)],
      [kept, decide(kept)],
    ]) {
      assert.deepEqual(plan(source({ records: all })).blobs, []);
    }
  });

  it("refuses to withdraw a record as if it were an artifact", () => {
    for (const digest of [kept.digest, sha256(serializeJsonl([kept]))]) {
      const withdrawn = new Set([digest]);
      const { remote } = setup();
      assert.throws(() => {
        push(source({ withdrawn }), remote);
      }, failsWith("not_an_artifact"));
      sync(source(), remote);
      const target = fresh();
      const revocations = { decisions: [], withdrawn };
      assert.throws(
        () => restore(remoteBackup(remote), target, options({ revocations })),
        failsWith("not_an_artifact"),
      );
      assert.equal(existsSync(join(target, "records.jsonl")), false);
    }
  });

  it("keeps an artifact, and other decisions on it, with a withheld decision", () => {
    const patch = { digest: sha256("render one"), authoredBy: "writer-1" };
    const on = (verdict: Decision["verdict"], overrides: Partial<Draft<Decision>> = {}) =>
      decide(kept, verdict, { target: patch, ...overrides });
    const from = source({
      records: [
        receipt("render", ["render one", "render two"]),
        on("approve"),
        on("revoke", secret),
      ],
    });
    const { blobs } = plan(from);
    assert.deepEqual(
      blobs.map((b) => b.kind),
      ["record", "artifact"],
    );
    assert.equal(blobs[1]?.digest, sha256("render two"));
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

  it("accepts only revocations on the revocation list, each once", () => {
    const { remote } = setup();
    sync(source(), remote);
    const list = (...decisions: Decision[]) =>
      options({ revocations: { decisions, withdrawn: new Set() } });
    const target = fresh();
    restore(remoteBackup(remote), target, list(revocation, revocation));
    assert.equal(readBack(target).length, records.length + 1);
    assert.throws(
      () => restore(remoteBackup(remote), fresh(), list(decide(claim("other")))),
      failsWith("not_a_revocation"),
    );
  });

  it("puts older versions of a revocation in order, so the machine can still back up", () => {
    const { remote } = setup();
    const at = (n: number, target: Claim) =>
      decide(target, "revoke", { id: "dec_same", createdAt: day(n) });
    const all = [...records, at(5, later)];
    const trusted = sync(source({ records: all }), remote);
    const kept = records.find((r): r is Claim => r.schema === "Claim" && r.id === "clm_kept");
    assert.ok(kept !== undefined);
    // Newest first, and one older than the version in the backup. It still counts.
    const decisions = [at(7, later), at(6, later), at(3, kept)];
    const target = fresh();
    restore(
      remoteBackup(remote),
      target,
      options({ trusted, revocations: { decisions, withdrawn: new Set() } }),
    );
    const restored = readBack(target);
    assert.deepEqual(
      restored.filter((r) => r.id === "dec_same").map((r) => r.createdAt),
      [3, 5, 6, 7].map(day),
    );
    assert.deepEqual(active(restored), []);
    const next = sync(source({ records: restored }), remote, trusted);
    // Two versions of the same time cannot be put in order, so nothing is restored.
    const tied = { decisions: [at(5, kept)], withdrawn: new Set<Sha256>() };
    const other = fresh();
    assert.throws(
      () => restore(remoteBackup(remote), other, options({ trusted: next, revocations: tied })),
      failsWith("invalid_source"),
    );
    assert.equal(existsSync(join(other, "records.jsonl")), false);
  });

  it("writes nothing inside a Git work tree", () => {
    const { remote } = setup();
    sync(source(), remote);
    const tree = fresh();
    mkdirSync(join(tree, ".git"), { recursive: true });
    const inside = join(tree, "copy");
    assert.throws(() => restore(remoteBackup(remote), inside, options()), /Git work tree/);
    assert.throws(
      () => copyToFolder(source(), inside, authenticator, { trusted: null }, NOW),
      /Git work tree/,
    );
    assert.equal(existsSync(inside), false);
  });

  it("writes nothing into a directory that others can open", () => {
    const { remote } = setup();
    sync(source(), remote);
    const open = fresh();
    mkdirSync(open);
    chmodSync(open, 0o755);
    assert.throws(() => restore(remoteBackup(remote), open, options()), /open to other users/);
    assert.throws(
      () => copyToFolder(source(), open, authenticator, { trusted: null }, NOW),
      /open to other users/,
    );
    assert.deepEqual(readdirSync(open), []);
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

  it("leaves a directory with anything else in it alone", () => {
    const { remote } = setup();
    sync(source(), remote);
    const other = fresh();
    mkdirSync(other, { mode: 0o700 });
    writeFileSync(join(other, "notes.txt"), "mine");
    const used = fresh();
    mkdirSync(used, { mode: 0o700 });
    new DigestStore(join(used, "objects")).put(Buffer.from("unrelated"));
    for (const target of [other, used]) {
      assert.throws(
        () => restore(remoteBackup(remote), target, options()),
        failsWith("target_not_empty"),
      );
    }
    assert.deepEqual(readdirSync(other), ["notes.txt"]);
  });

  it("needs a key of a useful length", () => {
    for (const key of ["", "short"]) {
      assert.throws(() => hmacAuthenticator(Buffer.from(key)), RangeError);
    }
  });

  it("rejects a checkpoint that is not ours", () => {
    const { remote } = setup();
    const head = sync(source(), remote);
    const stranger = options({
      authenticator: hmacAuthenticator(Buffer.from("another synthetic key, 32 bytes or more")),
    });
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
      lastSeq: () => 2,
      isWithdrawn: () => false,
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
    const head = publish(withdrawing(), remote, authenticator, { trusted: null });
    const target = fresh();
    restore(remoteBackup(remote), target, options({ trusted: head }));
    assert.equal(new DigestStore(join(target, "objects")).verify(digest), false);
  });

  it("leaves the backup usable when the withdrawal is cut short", () => {
    for (const cut of [false, true]) {
      const { control, remote } = setup();
      const head = sync(source(), remote);
      if (cut) {
        control.fault = (operation) => {
          if (operation === "object.delete") throw new RemoteError("unavailable", operation);
        };
        assert.throws(() => {
          push(withdrawing(), remote);
        }, failsWith("unavailable"));
        control.fault = () => undefined;
      } else push(withdrawing(), remote);
      // The local machine is lost before it could publish again.
      const target = fresh();
      const result = restore(remoteBackup(remote), target, options({ trusted: head }));
      assert.deepEqual([result.withdrawnSince, result.artifacts], [[digest], 1]);
      assert.deepEqual(new DigestStore(join(target, "objects")).list(), [sha256("render one")]);
    }
  });

  it("does not publish a withdrawal while the bytes are still there", () => {
    const { remote } = setup();
    const head = sync(source(), remote);
    const announce = () => publish(withdrawing(), remote, authenticator, { trusted: head });
    assert.throws(announce, failsWith("withdrawn"));
    assert.equal(held(remote), true);
    push(withdrawing(), remote);
    const trusted = announce();
    assert.equal(trusted.seq, 2);
    // A slow push puts them back, and this source does not know of the withdrawal.
    remote.put(`blobs/${digest.slice(7)}`, Buffer.from("x"));
    const unaware = { ...withdrawing(), withdrawn: new Set<Sha256>() };
    unaware.artifacts.delete(digest);
    assert.throws(
      () => publish(unaware, remote, authenticator, { trusted }),
      failsWith("withdrawn"),
    );
  });

  it("removes what an interrupted write left of a withdrawn artifact", () => {
    const { remote } = setup();
    sync(source(), remote);
    const target = fresh();
    const hex = digest.slice(7);
    new DigestStore(join(target, "objects")).put(Buffer.from("render one"));
    const directory = join(target, "objects", hex.slice(0, 2));
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const partial = `${hex.slice(2)}.00000000-0000-4000-8000-000000000000.tmp`;
    writeFileSync(join(directory, partial), "render t");
    const log = "records.jsonl.00000000-0000-4000-8000-000000000000.tmp";
    writeFileSync(join(target, log), "{");
    const revocations = { decisions: [], withdrawn: new Set([digest]) };
    restore(remoteBackup(remote), target, options({ revocations }));
    assert.ok(!existsSync(directory) || readdirSync(directory).length === 0);
    assert.deepEqual(readdirSync(target).sort(), ["objects", "records.jsonl"]);
  });

  it("stays withdrawn when a later run lacks the list", () => {
    const { remote } = setup();
    const head = sync(withdrawing(), remote);
    push(source(), remote);
    assert.equal(held(remote), false);
    assert.throws(
      () => publish(source(), remote, authenticator, { trusted: head }),
      failsWith("not_admitted"),
    );
    const folder = fresh();
    const copy = (from: Source) =>
      copyToFolder(from, folder, authenticator, { trusted: null }, NOW);
    copy(withdrawing());
    assert.throws(() => copy(source()), failsWith("withdrawn"));
    assert.equal(folderBackup(folder).read(digest), null);
    // A later list without it does not lose the entry.
    const without = source({ records: records.slice(0, -1) }, []);
    const next = copyToFolder(
      without,
      folder,
      authenticator,
      { trusted: null, rebuild: true },
      NOW,
    );
    assert.equal(next.seq, 2);
    assert.throws(() => copy(source()), failsWith("withdrawn"));
  });

  it("admits only a pending blob, even if the withdrawal lands during the check", () => {
    const { control, remote } = setup();
    push(source(), remote);
    // Blobs are admitted in the order they were sent, one batch each.
    const position = plan(source()).blobs.findIndex((b) => b.digest === digest) + 1;
    let batches = 0;
    control.fault = (operation, when) => {
      if (operation !== "db.batch" || when !== "before") return;
      if (++batches === position) push(withdrawing(), remote);
    };
    consume(remote);
    assert.ok(batches > position);
    const [row] = remote.query("SELECT state FROM blobs WHERE digest = ?", digest);
    assert.equal(row?.["state"], "withdrawn");
    assert.deepEqual(remote.query("SELECT 1 FROM admissions WHERE digest = ?", digest), []);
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
        () => publish(source(), remote, authenticator, { trusted: null }),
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
    // The next checkpoint no longer lists them as artifacts.
    sync(source({ withdrawn: new Set(copied) }), remote);
    restore(remoteBackup(remote), target, options());
    assert.ok(copied.every((d) => !objects.verify(d)));
  });
});

describe("a second local folder", () => {
  it("restores the same store without a remote", () => {
    const from = source();
    const folder = fresh();
    const head = copyToFolder(from, folder, authenticator, { trusted: null }, NOW);
    assert.deepEqual(copyToFolder(from, folder, authenticator, { trusted: head }, NOW), head);
    const target = fresh();
    restore(folderBackup(folder), target, options({ trusted: head }));
    assert.deepEqual(readBack(target), records);
    assert.deepEqual(new DigestStore(join(target, "objects")).list(), from.artifacts.list());
  });

  it("detects damage, repairs it on the next copy and removes withdrawn artifacts", () => {
    const from = source();
    const folder = fresh();
    copyToFolder(from, folder, authenticator, { trusted: null }, NOW);
    const digest = sha256("render two");
    const path = join(folder, "objects", digest.slice(7, 9), digest.slice(9));
    writeFileSync(path, "damaged");
    assert.throws(() => restore(folderBackup(folder), fresh(), options()), failsWith("damaged"));
    copyToFolder(from, folder, authenticator, { trusted: null }, NOW);
    restore(folderBackup(folder), fresh(), options());
    const head = copyToFolder(
      { ...from, withdrawn: new Set([digest]) },
      folder,
      authenticator,
      { trusted: null },
      NOW,
    );
    assert.equal(head.seq, 2);
    assert.throws(() => readFileSync(path), /ENOENT/);
  });

  it("reads a copy back before it counts as a backup", () => {
    const planned = plan(source());
    const good = new Map(planned.blobs.map((b) => [b.digest, b.bytes()]));
    const check = (changed: ReadonlyMap<Sha256, Uint8Array | null>, blobs = planned.blobs) => {
      requireRestorable(
        { ...planned, blobs },
        { read: (d) => (changed.has(d) ? changed.get(d)! : good.get(d)!) },
      );
    };
    check(new Map());
    for (const { digest: d } of [planned.blobs[0]!, planned.blobs.at(-1)!]) {
      for (const bytes of [null, Buffer.from("other")]) {
        assert.throws(() => {
          check(new Map([[d, bytes]]));
        }, failsWith("damaged"));
      }
    }
    // Intact, but nothing that a log can be read from.
    const bytes = Buffer.from("not a record\n");
    const blob = { digest: sha256(bytes), kind: "record" as const, bytes: () => bytes };
    assert.throws(() => {
      check(new Map([[blob.digest, bytes]]), [blob]);
    }, JsonlError);
  });

  it("writes no checkpoint for a copy that does not read back", (t) => {
    const folder = fresh();
    const only = source({}, []);
    t.mock.method(DigestStore.prototype, "get", () => Buffer.from("other"));
    assert.throws(
      () => copyToFolder(only, folder, authenticator, { trusted: null }, NOW),
      failsWith("damaged"),
    );
    assert.equal(existsSync(join(folder, "checkpoint.json")), false);
  });

  it("refuses an older folder than the one last written", () => {
    const folder = fresh();
    mkdirSync(folder, { mode: 0o700 });
    const trusted = { seq: 1, digest: sha256("x") };
    assert.throws(
      () => copyToFolder(source(), folder, authenticator, { trusted }, NOW),
      failsWith("stale_backup"),
    );
  });
});

describe("active claims", () => {
  it("needs a current, approved, unexpired and unrevoked version", () => {
    const one = claim("one", { statement: "One." });
    const two = claim("one", { statement: "Two." });
    const ids = (...all: EvidenceRecord[]) => active([origin, ...all]).length;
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
    assert.equal(ids(one, decide(one, "approve", { createdAt: "2026-03-01T00:00:00.000Z" })), 0);
    assert.equal(ids(one, decide(one, "approve", { project: "another" })), 0);
    const producer = one.provenance.producer;
    const self = decide(one, "approve", { decidedBy: { id: producer, role: "owner" } });
    assert.equal(ids(one, self), 0, "whatever author the decision names");
    const { digest: _, ...draft } = origin;
    const changed = sealRecord<"SourceRef">({ ...draft, createdAt: day(3) });
    assert.equal(ids(one, decide(one), changed), 0, "its source changed");
    assert.deepEqual(active([one, decide(one)]), [], "its source is missing");
    const other = claim("other");
    const version = { id: decide(one).id, createdAt: day(4) };
    assert.equal(ids(one, decide(one), decide(one, "abstain", version)), 0, "taken back");
    assert.equal(ids(one, decide(one), other, decide(other, "approve", version)), 1, "moved");
    const undone = decide(one, "approve", { id: revoke.id, createdAt: day(4) });
    assert.equal(ids(one, revoke, undone), 0, "a revocation cannot be replaced");
    const june = "2026-06-01T00:00:00.000Z";
    const no = decide(one, "reject", { id: "dec_rejection", createdAt: day(3) });
    const later = (verdict: "approve" | "abstain" | "reject") =>
      decide(one, verdict, { id: no.id, createdAt: june });
    for (const verdict of ["approve", "abstain"] as const) {
      assert.equal(ids(one, decide(one), no, later(verdict)), 0, "not replaced yet");
    }
    assert.equal(ids(one, decide(one), later("reject")), 0, "a later rejection is heeded early");
    const received = claim("one", { status: "received" });
    assert.equal(ids(received, decide(received)), 0);
  });
});
