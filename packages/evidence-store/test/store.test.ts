import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import {
  closeSync,
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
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
  serializeJsonl,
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
  writeAtomic,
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
    // Nothing else that stores private bytes may do so either.
    const inside = join(repo, "private");
    assert.throws(() => new DigestStore(inside), /outside every Git/);
    assert.throws(() => new RecordLog(inside), /outside every Git/);
    assert.throws(() => RecordIndex.rebuild(inside, golden), /outside every Git/);
    assert.deepEqual(readdirSync(repo), [".git"]);
  });

  it("refuses a directory that others can use", () => {
    for (const mode of [0o755, 0o710, 0o777]) {
      const path = fresh();
      mkdirSync(path);
      chmodSync(path, mode);
      assert.throws(() => openDataDir(path), /open to other users/);
      assert.throws(() => openPrivateDatabase(join(path, "a.sqlite")), /open to other users/);
      assert.equal(statSync(path).mode & 0o777, mode, "left as it was");
    }
  });

  it("keeps every file to its owner, and tightens one that was not", () => {
    const root = openDataDir(fresh());
    const modeOf = (name: string) => statSync(join(root, name)).mode & 0o777;
    const umask = process.umask(0);
    try {
      for (const name of ["log", "db"]) {
        writeFileSync(join(root, name), "");
        chmodSync(join(root, name), 0o666);
      }
      new RecordLog(join(root, "log")).append(golden);
      openPrivateDatabase(join(root, "db")).close();
      RecordIndex.rebuild(join(root, "index"), golden).close();
      writeAtomic(join(root, "file"), "x");
    } finally {
      process.umask(umask);
    }
    assert.deepEqual(["log", "db", "index", "file"].map(modeOf), Array(4).fill(0o600));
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
    chmodSync(path, 0o644);
    assert.throws(() => openPrivateDatabase(path, { readOnly: true }), /open to other users/);
    openPrivateDatabase(":memory:").close();
  });

  it("refuses a path that leads into a work tree", () => {
    const repo = fresh();
    mkdirSync(join(repo, ".git"), { recursive: true });
    writeFileSync(join(repo, "inside.sqlite"), "");
    const outside = openDataDir(fresh());
    symlinkSync(join(repo, "inside.sqlite"), join(outside, "link.sqlite"));
    assert.throws(() => openPrivateDatabase(join(repo, "a.sqlite")), /outside every Git/);
    assert.throws(() => openPrivateDatabase(join(outside, "link.sqlite")), /outside every Git/);
    symlinkSync(join(repo, "absent.sqlite"), join(outside, "broken.sqlite"));
    assert.throws(() => openPrivateDatabase(join(outside, "broken.sqlite")), /broken link/);
    assert.throws(() => openDataDir(join(outside, "broken.sqlite", "a")), /broken link/);
  });
});

describe("atomic writes", () => {
  it("refuses a Git work tree", () => {
    const repo = fresh();
    mkdirSync(join(repo, ".git"), { recursive: true });
    assert.throws(() => {
      writeAtomic(join(repo, "file"), "x");
    }, /outside every Git/);
    assert.deepEqual(readdirSync(repo), [".git"]);
    // The rename would put the file where the link is, not where it points.
    const outside = join(openDataDir(fresh()), "file");
    writeFileSync(outside, "old");
    symlinkSync(outside, join(repo, "link"));
    assert.throws(() => {
      writeAtomic(join(repo, "link"), "x");
    }, /outside every Git/);
    assert.throws(() => RecordIndex.rebuild(join(repo, "link"), golden), /outside every Git/);
    assert.deepEqual(readdirSync(repo), [".git", "link"]);
    assert.equal(readFileSync(outside, "utf8"), "old");
  });

  it("swaps in a new file and cleans up after a failure", () => {
    const root = openDataDir(fresh());
    const path = join(root, "file");
    writeAtomic(path, "old");
    const before = statSync(path).ino;
    const reader = openSync(path, "r");
    writeAtomic(path, "new");
    assert.notEqual(statSync(path).ino, before);
    assert.equal(readFileSync(reader, "utf8"), "old", "an open reader keeps the old content");
    closeSync(reader);
    mkdirSync(join(root, "taken"));
    assert.throws(() => {
      writeAtomic(join(root, "taken"), "x");
    });
    assert.deepEqual(readdirSync(root), ["file", "taken"]);
  });
});

describe("digest store", () => {
  it("refuses a directory whose names others can read", () => {
    const root = fresh();
    mkdirSync(root, { recursive: true });
    chmodSync(root, 0o755);
    assert.throws(() => new DigestStore(root), /open to other users/);
  });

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

  it("undoes the whole batch when an append is interrupted, not just its last line", () => {
    const log = new RecordLog(fresh());
    log.append(golden);
    const { size } = statSync(log.path);
    // What a crash leaves after the first of two records was written.
    writeFileSync(`${log.path}.pending`, `${size}\n`);
    const extra = new RecordLog(fresh());
    extra.append([claim({ id: "clm_first" })]);
    appendFileSync(log.path, readFileSync(extra.path));
    assert.throws(() => log.read(), isStoreError("torn_log"));
    assert.throws(() => log.append(golden), isStoreError("torn_log"));
    assert.equal(log.recover(), statSync(extra.path).size);
    assert.deepEqual(log.read(), golden);
    // Interrupted while writing the note, before anything was appended.
    writeFileSync(`${log.path}.pending`, "1");
    assert.equal(log.recover(), 0);
    assert.deepEqual(log.read(), golden);
  });

  it("leaves the log as it was when an append fails", () => {
    const log = new RecordLog(fresh());
    log.append(golden.slice(0, 1));
    const before = readFileSync(log.path);
    // A real failed write: the file may grow by part of the batch and no further.
    const blocks = Math.ceil(before.length / 1024) + 1;
    const store = new URL("../src/index.ts", import.meta.url).href;
    const script = `
      const { RecordLog } = await import(${JSON.stringify(store)});
      const { parseJsonl } = await import(import.meta.resolve("@generatedart/contracts"));
      const { readFileSync } = await import("node:fs");
      try {
        new RecordLog(process.argv[1]).append(parseJsonl(readFileSync(0)));
      } catch (error) {
        console.log(error.code);
      }`;
    const output = execFileSync(
      "bash",
      ["-c", 'ulimit -f "$0" && exec "$@"', String(blocks)].concat([
        process.execPath,
        "--input-type=module",
        "-e",
        script,
        log.path,
      ]),
      { cwd: import.meta.dirname, input: serializeJsonl(golden), encoding: "utf8", stdio: "pipe" },
    );
    assert.equal(output.trim(), "EFBIG");
    assert.deepEqual(readFileSync(log.path), before);
    assert.equal(existsSync(`${log.path}.pending`), false);
  });

  it("refuses a version older than the current one", () => {
    const log = new RecordLog(fresh());
    const at = (day: number, status: Claim["status"]) =>
      claim({ id: "clm_one", status, createdAt: `2026-01-0${day}T00:00:00.000Z` });
    log.append([at(2, "approved"), at(3, "revoked")]);
    assert.throws(() => log.append([at(1, "approved")]), isStoreError("older_version"));
    assert.throws(
      () => log.append([at(5, "revoked"), at(4, "approved")]),
      isStoreError("older_version"),
    );
    assert.throws(() => log.append([at(3, "approved")]), isStoreError("older_version"));
    assert.deepEqual(log.append([at(2, "approved")]), [], "already stored");
    assert.equal(log.read().length, 2);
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

  it("refuses a limit that is not a count", () => {
    const index = RecordIndex.inMemory([approved]);
    for (const limit of [-1, 0.5, NaN]) {
      assert.throws(() => ids(index, "seed", { limit }), RangeError);
    }
    assert.deepEqual(ids(index, "seed", { limit: 0 }), []);
    index.close();
  });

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
    const root = openDataDir(fresh());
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

  it("needs a real instant to judge expiry by", () => {
    const index = RecordIndex.inMemory([approved]);
    for (const now of ["", "0", "2026-06-01", "2026-13-01T00:00:00.000Z"]) {
      assert.throws(() => ids(index, "seed", { now }), isStoreError("invalid_time"), now);
    }
  });

  it("treats query syntax as text", () => {
    const index = RecordIndex.inMemory([approved]);
    assert.deepEqual(ids(index, 'seed" OR "1'), []);
    assert.deepEqual(ids(index, "seed NOT statement:*"), []);
    assert.deepEqual(ids(index, "()*"), []);
  });
});
