import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import {
  canonicalize,
  ContractError,
  type ContractErrorCode,
  JsonlError,
  maxClassification,
  migrateRecord,
  parseJsonl,
  parseRecord,
  resolveEvidence,
  sealRecord,
  serializeJsonl,
  serializeRecord,
  sliceLines,
  structuredDigest,
  validateRecord,
  verifyContent,
} from "../src/index.ts";
import { validateFiles } from "../src/cli.ts";
import { claim, golden, source, SYNTHETIC_TEXT, task } from "./builders.ts";

const fixture = (path: string) => readFileSync(new URL(`../fixtures/${path}`, import.meta.url));
const throwsCode = (fn: () => unknown, code: ContractErrorCode, path?: string) => {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof ContractError, String(error));
    assert.equal(error.code, code);
    if (path !== undefined) assert.equal(error.path, path);
    return true;
  });
};

describe("canonical serialization", () => {
  it("matches RFC 8785 for keys, numbers and escapes", () => {
    // The key-ordering example of RFC 8785 section 3.2.3.
    const value = {
      "\u20ac": 1,
      "\r": 2,
      "\ufb33": 3,
      "1": 4,
      "\u{1f600}": 5,
      "\u0080": 6,
      "\u00f6": 7,
    };
    assert.equal(
      canonicalize(value),
      '{"\\r":2,"1":4,"\u0080":6,"\u00f6":7,"\u20ac":1,"\u{1f600}":5,"\ufb33":3}',
    );
    assert.equal(
      canonicalize([JSON.parse("333333333.33333329"), 1e30, 4.5, 2e-3, 1e-27, -0]),
      "[333333333.3333333,1e+30,4.5,0.002,1e-27,0]",
    );
  });

  it("rejects values JSON would drop or coerce", () => {
    for (const value of [
      undefined,
      NaN,
      Infinity,
      1n,
      new Date(0),
      new Map(),
      "\ud800",
      new Array(1),
    ]) {
      throwsCode(() => canonicalize({ value }), "not_serializable");
    }
    let deep: unknown = 0;
    for (let i = 0; i < 100; i++) deep = [deep];
    throwsCode(() => canonicalize(deep), "not_serializable");
  });

  it("separates digest domains", () => {
    assert.notEqual(structuredDigest("a", {}), structuredDigest("b", {}));
  });
});

describe("golden examples", () => {
  it("round trip byte for byte and keep identity", () => {
    const bytes = fixture("valid/golden.jsonl");
    const records = parseJsonl(bytes);
    assert.deepEqual(new Set(records.map((r) => r.schema)).size, 5);
    assert.equal(serializeJsonl(records), bytes.toString("utf8"));
    for (const record of records) {
      assert.deepEqual(migrateRecord(record), record);
      assert.equal(parseRecord(serializeRecord(record)).digest, record.digest);
    }
  });

  it("match the builders, so digests cannot drift silently", () => {
    assert.equal(fixture("valid/golden.jsonl").toString("utf8"), serializeJsonl(golden()));
  });

  it("do not depend on key order in memory", () => {
    const { digest, ...body } = task();
    const reversed = Object.fromEntries(Object.entries(body).reverse()) as typeof body;
    assert.equal(sealRecord<"Task">(reversed).digest, digest);
  });
});

describe("invalid examples", () => {
  const cases = JSON.parse(fixture("invalid/cases.json").toString("utf8")) as {
    name: string;
    code: ContractErrorCode;
    path: string;
    line: string;
  }[];
  for (const { name, code, path, line } of cases) {
    it(name, () => {
      throwsCode(() => parseRecord(line), code, path);
    });
  }

  it("cover every record type", () => {
    for (const prefix of ["source", "claim", "task", "receipt", "decision"]) {
      assert.ok(
        cases.some((c) => c.name.startsWith(prefix)),
        prefix,
      );
    }
  });

  it("never echo record values in errors", () => {
    const line = serializeRecord(claim()).replace('"statement":"', '"statement":"SENTINEL');
    assert.throws(
      () => parseRecord(line),
      (error: Error) => !error.message.includes("SENTINEL"),
    );
    assert.throws(
      () => parseRecord("SENTINEL"),
      (error: Error) => !error.message.includes("SENTINEL"),
    );
  });
});

describe("byte-level input", () => {
  const line = Buffer.from(serializeRecord(claim()));

  it("rejects invalid UTF-8 and byte-order marks", () => {
    const broken = Buffer.from(line);
    broken[broken.indexOf("Sentinel")] = 0xff;
    throwsCode(() => parseRecord(broken), "invalid_utf8");
    throwsCode(
      () => parseRecord(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), line])),
      "invalid_json",
    );
  });

  it("rejects whitespace, truncation and duplicates with a line number", () => {
    throwsCode(() => parseRecord(` ${line.toString()}`), "not_canonical");
    const text = line.toString();
    const at = (input: string, expected: number, code: ContractErrorCode) => {
      assert.throws(
        () => parseJsonl(input),
        (e) => e instanceof JsonlError && e.line === expected && e.error.code === code,
      );
    };
    at(`${text}\n${text}`, 2, "invalid_json");
    at(`${text}\n${text}\n`, 2, "duplicate_record");
    at(`${text}\n\n`, 2, "invalid_json");
  });
});

describe("evidence resolution", () => {
  const lookup = (record: ReturnType<typeof source>) => (id: string) =>
    id === record.id ? record : undefined;

  it("resolves to a revision, a location and matching bytes", () => {
    const [resolved] = resolveEvidence(claim(), lookup(source()));
    assert.equal(resolved?.origin.kind, "git");
    verifyContent(resolved, Buffer.from(SYNTHETIC_TEXT));
  });

  it("fails on absent, stale, foreign and more restricted sources", () => {
    throwsCode(() => resolveEvidence(claim(), () => undefined), "unresolved_reference");
    const link = (record: ReturnType<typeof source>) =>
      claim({ evidence: [{ sourceId: record.id, sourceDigest: record.digest }] });
    const newer = source({ createdAt: "2026-01-02T00:00:00.000Z" });
    throwsCode(() => resolveEvidence(claim(), lookup(newer)), "stale_reference");
    const foreign = source({ project: "platform" });
    throwsCode(() => resolveEvidence(link(foreign), lookup(foreign)), "project_mismatch");
    const secret = source({ classification: "private" });
    throwsCode(() => resolveEvidence(link(secret), lookup(secret)), "classification_violation");
  });

  it("does not trust a source that was edited after it was sealed", () => {
    const edited = { ...source(), classification: "public" as const, policyVersion: "other" };
    throwsCode(() => resolveEvidence(claim(), lookup(edited)), "digest_mismatch");
  });

  it("does not let an observed claim rest on synthetic evidence", () => {
    const observed = claim({
      provenance: { ...claim().provenance, evidenceClass: "observed" },
    });
    throwsCode(() => resolveEvidence(observed, lookup(source())), "semantic_violation");
  });

  it("detects changed bytes", () => {
    throwsCode(
      () => {
        verifyContent(source(), Buffer.from(SYNTHETIC_TEXT.replace("7", "8")));
      },
      "content_mismatch",
      "/content",
    );
  });

  it("slices exact line bytes", () => {
    const bytes = Buffer.from("a\r\nb\nc");
    assert.equal(Buffer.from(sliceLines(bytes, 1, 1)).toString(), "a\r\n");
    assert.equal(Buffer.from(sliceLines(bytes, 2, 3)).toString(), "b\nc");
    for (const [start, end] of [
      [0, 1],
      [3, 4],
      [2, 1],
    ] as const) {
      throwsCode(() => sliceLines(bytes, start, end), "unresolved_reference");
    }
    throwsCode(() => sliceLines(Buffer.alloc(0), 1, 1), "unresolved_reference");
  });

  it("orders classifications", () => {
    assert.equal(maxClassification(["public", "private", "internal"]), "private");
  });
});

describe("migration", () => {
  const old = {
    schema: "Task",
    schemaVersion: 0,
    id: task().id,
    name: "Change the synthetic canvas size",
  };
  const toV1 = {
    schema: "Task",
    from: 0,
    migrate: (value: Record<string, unknown>) => ({
      ...task({ title: value["name"] as string }),
    }),
  };

  it("applies registered steps and validates the result", () => {
    assert.equal(migrateRecord(old, [toV1]).digest, task().digest);
  });

  it("fails closed on missing steps, future versions and skipped versions", () => {
    throwsCode(() => migrateRecord(old), "unsupported_version");
    throwsCode(() => migrateRecord({ ...task(), schemaVersion: 2 }, [toV1]), "unsupported_version");
    throwsCode(() => validateRecord({ ...task(), schemaVersion: "1" }), "unsupported_version");
    const skips = { ...toV1, migrate: () => ({ ...old }) };
    throwsCode(() => migrateRecord(old, [skips]), "unsupported_version");
    throwsCode(() => migrateRecord({ ...old, id: "tsk_other" }, [toV1]), "semantic_violation");
  });
});

describe("offline command", () => {
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });

  it("reports a stale claim whatever order the source versions are in", () => {
    const newer = source({ createdAt: "2026-01-02T00:00:00.000Z" });
    const dir = mkdtempSync(join(tmpdir(), "ga-contracts-"));
    try {
      for (const records of [
        [source(), newer, claim()],
        [newer, source(), claim()],
      ]) {
        const file = join(dir, "evidence.jsonl");
        writeFileSync(file, serializeJsonl(records));
        const { ok, lines } = validateFiles([file]);
        assert.equal(ok, false);
        assert.match(lines.join("\n"), /stale_reference/);
      }
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("keeps the same source ID in two projects apart", () => {
    const dir = mkdtempSync(join(tmpdir(), "ga-contracts-"));
    try {
      const file = join(dir, "evidence.jsonl");
      const elsewhere = source({ project: "platform" });
      for (const records of [
        [source(), elsewhere, claim()],
        [elsewhere, source(), claim()],
      ]) {
        writeFileSync(file, serializeJsonl(records));
        assert.deepEqual(validateFiles([file]).ok, true);
      }
      const evidence = [{ sourceId: elsewhere.id, sourceDigest: elsewhere.digest }];
      writeFileSync(file, serializeJsonl([elsewhere, claim({ evidence })]));
      assert.match(validateFiles([file]).lines.join("\n"), /project_mismatch/);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it("passes on golden examples and fails on anything else", () => {
    assert.equal(run("validate").status, 0);
    const bad = run(
      "validate",
      fileURLToPath(new URL("../fixtures/invalid/cases.json", import.meta.url)),
    );
    assert.equal(bad.status, 1);
    assert.match(bad.stdout, /FAIL/);
    assert.equal(run().status, 2);
  });
});
