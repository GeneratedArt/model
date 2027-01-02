import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const root = fileURLToPath(new URL("../../..", import.meta.url));
test("offline video worker and evaluator fixtures", (t) => {
  const result = spawnSync("python3", ["-B", "research/local-art-video/test/video_cases.py"], {
    cwd: root,
    env: {
      ...process.env,
      PYTHONPATH:
        "research/image-synthesis/src:research/image-synthesis/test:research/local-art-video/src",
    },
    encoding: "utf8",
    timeout: 20000,
  });
  if (result.error && "code" in result.error && result.error.code === "ENOENT") {
    t.skip("python3 is unavailable");
    return;
  }
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Ran 6 tests/u);
});

test("prepared local pipeline boundaries", (t) => {
  const result = spawnSync("python3", ["-B", "research/image-synthesis/test/pipeline_cases.py"], {
    cwd: root,
    env: {
      ...process.env,
      PYTHONPATH:
        "research/image-synthesis/src:research/image-synthesis/test:research/local-art-video/src",
    },
    encoding: "utf8",
    timeout: 20000,
  });
  if (result.error && "code" in result.error && result.error.code === "ENOENT") {
    t.skip("python3 is unavailable");
    return;
  }
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Ran 6 tests/u);
});
