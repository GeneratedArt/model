import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("paired specialization and dry proposal contracts in CPython", (t) => {
  const reply = spawnSync(
    "python3",
    ["-B", "-m", "unittest", "discover", "-s", "research/specialization"],
    {
      encoding: "utf8",
      timeout: 10000,
    },
  );
  if (reply.error && "code" in reply.error && reply.error.code === "ENOENT") {
    t.skip("python3 unavailable");
    return;
  }
  assert.equal(reply.status, 0, reply.stderr);
});
