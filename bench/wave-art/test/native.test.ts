import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const manifest = "native/rust/art-audio/Cargo.toml";

test("the independent Python wave math, geometry and visual frame references pass", () => {
  const result = spawnSync("python3", ["-B", "bench/wave-art/test_waves.py"], {
    encoding: "utf8",
    timeout: 45_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test("causal features and shifted or discontinuous PCM timestamps have independent checks", () => {
  const result = spawnSync("python3", ["-B", "bench/wave-art/test_reactive.py"], {
    encoding: "utf8",
    timeout: 45_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test(
  "Rust oscillator, replay and cancellation tests and independent decoded PCM checks pass",
  { skip: process.env["GART_RUN_AV_RUST"] === "1" ? false : "opt-in Rust synthesis fixture" },
  (t) => {
    const target = mkdtempSync(join(tmpdir(), "gart-av-rust-"));
    t.after(() => rmSync(target, { recursive: true, force: true }));
    const options = { encoding: "utf8" as const, timeout: 45_000 };
    for (const command of ["test", "build"]) {
      const result = spawnSync(
        "cargo",
        [command, "--manifest-path", manifest, "--locked", "--offline", "--target-dir", target],
        options,
      );
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
    }
    const rust = join(
      target,
      "debug",
      process.platform === "win32" ? "generatedart-art-audio.exe" : "generatedart-art-audio",
    );
    const result = spawnSync("python3", ["-B", "bench/wave-art/test_waves.py"], {
      ...options,
      env: { ...process.env, GART_AUDIO_ENGINE: rust },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  },
);
