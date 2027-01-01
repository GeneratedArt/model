import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("source-bound history, chronology, permissions and original design controls", () => {
  const probe = spawnSync("python3", ["-B", "knowledge/art-history/test_history.py"], {
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr);
});
