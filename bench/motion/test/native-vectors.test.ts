import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { join } from "node:path";
import { tokenStream } from "../../p5/src/streams.ts";

const token = "0x" + "ffffffff" + "a".repeat(56);
test("native fixture uses the token prefix without collapsing full hashes", () => {
  const a = tokenStream(token),
    b = tokenStream(token.slice(0, -1) + "b");
  assert.notEqual(token, token.slice(0, -1) + "b");
  assert.deepEqual(Array.from({ length: 12 }, a), Array.from({ length: 12 }, b));
});
test(
  "Rust fixture parity with TypeScript and independent Python vectors",
  {
    skip:
      process.env["GART_RUN_RENDER_RUST"] === "1" ? false : "opt-in audited Rust fixture toolchain",
  },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), "gart-rust-fixture-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const cargo = spawnSync(
      "cargo",
      [
        "test",
        "--offline",
        "--locked",
        "--manifest-path",
        "native/rust/creative-core/Cargo.toml",
        "--target-dir",
        root,
      ],
      { encoding: "utf8", timeout: 60_000 },
    );
    assert.equal(cargo.status, 0, cargo.stderr);
    const py = spawnSync(
      "python3",
      [
        "-B",
        "-c",
        "from make_vectors import mulberry; import json,sys; print(json.dumps(mulberry(int(sys.argv[1]),128)))",
        String(0xffffffff),
      ],
      {
        env: { ...process.env, PYTHONPATH: "bench/algorithms/reference" },
        encoding: "utf8",
        timeout: 10000,
      },
    );
    assert.equal(py.status, 0, py.stderr);
    const rust = spawnSync(
      "cargo",
      [
        "run",
        "--quiet",
        "--offline",
        "--locked",
        "--manifest-path",
        "native/rust/creative-core/Cargo.toml",
        "--target-dir",
        root,
        "--",
        "words-v1",
        token,
        "128",
      ],
      { encoding: "utf8", timeout: 60000 },
    );
    assert.equal(rust.status, 0, rust.stderr);
    const actual = JSON.parse(rust.stdout) as { version: number; words: number[] };
    const reference = JSON.parse(py.stdout) as number[];
    const legacy = tokenStream(token);
    assert.equal(rust.stdout, JSON.stringify({ version: 1, words: reference }) + "\n");
    assert.deepEqual(actual.words, reference);
    assert.deepEqual(
      actual.words,
      Array.from({ length: 128 }, () => legacy() * 2 ** 32),
    );
  },
);
