import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("the offline Python fixture lane validates source, consent, numerical and replay contracts", () => {
  const result = spawnSync("python3", ["-B", "apps/art-inputs/test_studies.py"], {
    encoding: "utf8",
    timeout: 45_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test("local file adapters and decoded artworks retain independent source provenance", () => {
  const result = spawnSync("python3", ["-B", "apps/art-inputs/test_lineage.py"], {
    encoding: "utf8",
    timeout: 45_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test(
  "the offline Rust fixture lane verifies ordered replay, resets and anti-aliasing",
  { skip: process.env["GART_RUN_DATA_RUST"] === "1" ? false : "opt-in Rust fixture toolchain" },
  (t) => {
    const target = mkdtempSync(join(tmpdir(), "gart-data-rust-"));
    t.after(() => rmSync(target, { recursive: true, force: true }));
    const result = spawnSync(
      "cargo",
      [
        "test",
        "--all-targets",
        "--locked",
        "--offline",
        "--manifest-path",
        "native/rust/art-streams/Cargo.toml",
        "--target-dir",
        target,
      ],
      { encoding: "utf8", timeout: 45_000 },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  },
);

test("the synchronized fixture timeline protects gaps, normalized locality and consent", () => {
  const result = spawnSync("python3", ["-B", "apps/art-inputs/test_timeline.py"], {
    encoding: "utf8",
    timeout: 45_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});
