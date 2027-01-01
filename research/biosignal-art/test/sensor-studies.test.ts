import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("private fixture release, spatial controls, and decoded study audio remain bounded", () => {
  const result = spawnSync("python3", ["-B", "research/biosignal-art/test_sensor_studies.py"], {
    encoding: "utf8",
    timeout: 45_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});
