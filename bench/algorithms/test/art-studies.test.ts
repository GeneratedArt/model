import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

it("matches independent mathematical art references and detects deliberate defects", (context) => {
  const result = spawnSync("python3", ["-B", "-m", "unittest", "test_art_studies"], {
    cwd: fileURLToPath(new URL("../reference/", import.meta.url)),
    encoding: "utf8",
    timeout: 15_000,
  });
  if (result.error && "code" in result.error && result.error.code === "ENOENT") {
    context.skip("Python 3 is unavailable");
    return;
  }
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});
