import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("field view, edit and provenance controls in CPython", (t) => {
  const reply = spawnSync("python3", ["-B", "research/neural-fields/test/control_cases.py"], {
    env: { ...process.env, PYTHONPATH: "research/neural-fields/src" },
    encoding: "utf8",
    timeout: 10000,
  });
  if (reply.error && "code" in reply.error && reply.error.code === "ENOENT") {
    t.skip("python3 unavailable");
    return;
  }
  assert.equal(reply.status, 0, reply.stderr);
  assert.match(reply.stderr, /Ran 3 tests/u);
});
