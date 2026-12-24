import assert from "node:assert/strict";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  type Claim,
  type Draft,
  type EvidenceRecord,
  parseJsonl,
  sealRecord,
  sha256,
} from "@generatedart/contracts";
import {
  dataDirPath,
  DigestStore,
  openDataDir,
  openPrivateDatabase,
  RecordIndex,
  RecordLog,
  StoreError,
} from "../src/index.ts";

const golden = parseJsonl(
  readFileSync(new URL("../../contracts/fixtures/valid/golden.jsonl", import.meta.url)),
);
const base = golden.find((record) => record.schema === "Claim")!;
const claim = (overrides: Partial<Draft<Claim>>) => {
  const { digest: _, ...draft } = { ...base, ...overrides };
  return sealRecord<"Claim">(draft);
};
const isStoreError = (code: string) => (error: unknown) =>
  error instanceof StoreError && error.code === code;

let dir: string;
let n = 0;
const fresh = () => join(dir, String(n++));
before(() => {
  dir = mkdtempSync(join(tmpdir(), "ga-store-"));
});
after(() => {
  rmSync(dir, { recursive: true });
});

describe("data directory", () => {
  it("prefers an absolute GENERATEDART_HOME", () => {
    assert.equal(dataDirPath({ GENERATEDART_HOME: "/x/y" }), "/x/y");
    assert.equal(dataDirPath({ XDG_DATA_HOME: "/x" }), "/x/generatedart");
    assert.throws(() => dataDirPath({ GENERATEDART_HOME: "relative" }));
  });

  it("is private and never inside a work tree, even through a symlink", () => {
    const path = openDataDir(join(fresh(), "data"));
    assert.equal(statSync(path).mode & 0o777, 0o700);
    const repo = fresh();
    mkdirSync(join(repo, ".git"), { recursive: true });
    const link = fresh();
    symlinkSync(repo, link);
    for (const inside of [repo, join(repo, "a/b"), join(link, "a")]) {
      assert.throws(() => openDataDir(inside), /outside every Git work tree/);
    }
    assert.throws(() => openDataDir(import.meta.dirname));
  });
});

describe("private database", () => {
  it("opens outside work trees with owner-only access", () => {
    const path = join(fresh(), "own.sqlite");
    const db = openPrivateDatabase(path);
    db.exec("CREATE TABLE t (x INTEGER) STRICT");
    db.close();
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const reader = openPrivateDatabase(path, { readOnly: true });
    assert.throws(() => {
      reader.exec("INSERT INTO t VALUES (1)");
    });
    reader.close();
    openPrivateDatabase(":memory:").close();
  });

  it("refuses a path that leads into a work tree", () => {
    const repo = fresh();
    mkdirSync(join(repo, ".git"), { recursive: true });
    writeFileSync(join(repo, "inside.sqlite"), "");
    const outside = fresh();
    mkdirSync(outside);
    symlinkSync(join(repo, "inside.sqlite"), join(outside, "link.sqlite"));
    assert.throws(() => openPrivateDatabase(join(repo, "a.sqlite")), /outside every Git/);
    assert.throws(() => openPrivateDatabase(join(outside, "link.sqlite")), /outside every Git/);
    symlinkSync(join(repo, "absent.sqlite"), join(outside, "broken.sqlite"));
    assert.throws(() => openPrivateDatabase(join(outside, "broken.sqlite")), /broken link/);
    assert.throws(() => openDataDir(join(outside, "broken.sqlite", "a")), /broken link/);
  });
});

describe("digest store", () => {
  it("stores once, lists and verifies", () => {
    const store = new DigestStore(fresh());
    const digest = store.put(Buffer.from("synthetic"));
    assert.equal(store.put(Buffer.from("synthetic")), digest);
    assert.deepEqual(store.list(), [digest]);
    assert.equal(Buffer.from(store.get(digest)).toString(), "synthetic");
    store.delete(digest);
    assert.throws(() => store.get(digest), isStoreError("not_found"));
  });

  it("detects changed bytes and repairs them on the next put", () => {
    const root = fresh();
    const store = new DigestStore(root);
    const digest = store.put(Buffer.from("synthetic"));
    writeFileSync(join(root, digest.slice(7, 9), digest.slice(9)), "synthetix");
    assert.throws(() => store.get(digest), isStoreError("corrupt"));
    assert.equal(store.verify(digest), false);
    store.put(Buffer.from("synthetic"));
    assert.equal(store.verify(digest), true);
  });

  it("rejects digests that could escape the root", () => {
    const store = new DigestStore(fresh());
    assert.throws(() => store.get("sha256:../../etc/passwd"), isStoreError("invalid_digest"));
    assert.throws(() => store.verify(sha256("x").toUpperCase()), isStoreError("invalid_digest"));
  });
});

describe("record log", () => {
  it("appends idempotently", () => {
    const log = new RecordLog(fresh());
    assert.equal(log.append(golden).length, 5);
    assert.deepEqual(log.append(golden), []);
    assert.deepEqual(log.read(), golden);
  });

  it("reports a torn append and recovers only the tail", () => {
    const log = new RecordLog(fresh());
    log.append(golden);
    appendFileSync(log.path, '{"schema":"Cla');
    assert.throws(() => log.read(), isStoreError("torn_log"));
    assert.throws(() => log.append(golden), isStoreError("torn_log"));
    assert.equal(log.recover(), 14);
    assert.equal(log.recover(), 0);
    assert.deepEqual(log.read(), golden);
  });

  it("does not repair damage in the middle", () => {
    const log = new RecordLog(fresh());
    log.append(golden);
    writeFileSync(log.path, readFileSync(log.path, "utf8").replace("src/art.ts", "src/arx.ts"));
    assert.equal(log.recover(), 0);
    assert.throws(() => log.read(), /line 1: digest_mismatch/);
  });
});

describe("record index", () => {
  const options = {
    project: "synthetic",
    maxClassification: "public",
    now: "2026-06-01T00:00:00.000Z",
  } as const;
  const approved = claim({ id: "clm_approved", status: "approved" });
  const ids = (index: RecordIndex, query = "seed", o = {}) =>
    index.searchClaims(query, { ...options, ...o }).map((c) => c.id);

  it("rebuilds twice to the same logical content", () => {
    const records = [...golden, approved];
    const path = fresh();
    const first = RecordIndex.rebuild(path, records);
    const dump = first.logicalDump();
    first.close();
    const second = RecordIndex.rebuild(path, records);
    assert.equal(second.logicalDump(), dump);
    assert.equal(RecordIndex.inMemory(records).logicalDump(), dump);
    assert.notEqual(RecordIndex.inMemory(golden).logicalDump(), dump);
    assert.deepEqual(second.getByDigest(approved.digest), approved);
    second.close();
  });

  it("keeps the old index when a rebuild fails", () => {
    const root = fresh();
    mkdirSync(root);
    const path = join(root, "index");
    RecordIndex.rebuild(path, golden).close();
    const before = readFileSync(path);
    const forged = { ...golden[0]!, id: "src_forged" } as EvidenceRecord;
    assert.throws(() => RecordIndex.rebuild(path, [...golden, forged]), /digest_mismatch/);
    assert.deepEqual(readFileSync(path), before);
    assert.deepEqual(readdirSync(root), ["index"]);
  });

  it("finds only current, approved, unexpired claims in scope", () => {
    const index = RecordIndex.inMemory([
      ...golden, // its claim is only "received"
      approved,
      claim({ id: "clm_foreign", status: "approved", project: "platform" }),
      claim({ id: "clm_private", status: "approved", classification: "private" }),
      claim({ id: "clm_expired", status: "approved", expiresAt: "2026-02-01T00:00:00.000Z" }),
      claim({ id: "clm_revoked", status: "approved" }),
      claim({ id: "clm_revoked", status: "revoked" }),
    ]);
    assert.deepEqual(ids(index), ["clm_approved"]);
    assert.deepEqual(ids(index, "生成"), ["clm_approved"]);
    assert.deepEqual(ids(index, "seed", { project: "platform" }), ["clm_foreign"]);
    assert.deepEqual(ids(index, "seed", { maxClassification: "private" }).sort(), [
      "clm_approved",
      "clm_private",
    ]);
    const current = index.getCurrent("synthetic", "clm_revoked");
    assert.equal(current?.schema === "Claim" && current.status, "revoked");
  });

  it("treats query syntax as text", () => {
    const index = RecordIndex.inMemory([approved]);
    assert.deepEqual(ids(index, 'seed" OR "1'), []);
    assert.deepEqual(ids(index, "seed NOT statement:*"), []);
    assert.deepEqual(ids(index, "()*"), []);
  });
});
