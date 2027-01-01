import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("editable comparative studies preserve geometry, provenance and temporal invariants", () => {
  const result = spawnSync("python3", ["-B", "labs/viewpoint-studies/test_comparative.py"], {
    cwd: new URL("../../../", import.meta.url),
    encoding: "utf8",
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});
