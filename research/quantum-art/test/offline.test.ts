import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("independent quantum-walk fixtures in CPython", (t) => {
  const reply = spawnSync("python3", ["-B", "research/quantum-art/test/walk_cases.py"], {
    env: { ...process.env, PYTHONPATH: "research/quantum-art/src" },
    encoding: "utf8",
    timeout: 10000,
  });
  if (reply.error && "code" in reply.error && reply.error.code === "ENOENT") {
    t.skip("python3 unavailable");
    return;
  }
  assert.equal(reply.status, 0, reply.stderr);
  assert.match(reply.stderr, /Ran 4 tests/u);
});
