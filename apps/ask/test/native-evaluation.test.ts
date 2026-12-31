import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("native retrieval preserves permission scope and compares independent SQLite FTS5", () => {
  const local = spawnSync("python3", ["-B", "native/python/retrieval/test_retrieval.py"], {
    cwd: new URL("../../..", import.meta.url),
    encoding: "utf8",
    timeout: 45_000,
  });
  assert.ifError(local.error);
  assert.equal(local.status, 0, local.stderr);
});
