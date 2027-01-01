import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runDemo } from "../../../apps/creative-demo/src/pipeline.ts";
import { parseManifest, verifyBundle } from "../../../packages/artwork-manifest/src/index.ts";
import { structuredDigest } from "../../../packages/contracts/src/index.ts";
import { admitArtistRecipe } from "../src/artist-recipe.ts";
import { type ProgramIntent } from "../src/synthesis.ts";

test("the native recipe registry and the fixed comparison matrix pass in Python", (context) => {
  const directory = fileURLToPath(new URL("../../../native/python/creative/", import.meta.url));
  const result = spawnSync("python3", ["-B", "-m", "unittest", "discover", "-s", directory], {
    encoding: "utf8",
    timeout: 5000,
    maxBuffer: 4096,
  });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    context.skip("Python unavailable");
    return;
  }
  assert.equal(result.status, 0, result.stderr);
});

test("the Python studio release binds to the Canvas fixture only after exact lineage checks", (context) => {
  const script = fileURLToPath(
    new URL("../../../native/python/creative/experiment.py", import.meta.url),
  );
  const result = spawnSync("python3", ["-B", script, "--canvas-fixture"], {
    encoding: "utf8",
    timeout: 5000,
    maxBuffer: 4096,
  });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    context.skip("Python unavailable");
    return;
  }
  assert.equal(result.status, 0);
  const intent: ProgramIntent = {
    version: 1,
    briefDigest: structuredDigest("creative-demo/v1/brief", "gradient-grid"),
    target: "canvas",
    width: 96,
    height: 96,
    frames: 48,
    seed: 17,
    palette: ["#79e5ca", "#ffc889"],
    arrangement: "constellation",
    motion: true,
    fixedFocus: true,
    density: 18,
    lockedDensity: true,
  };
  const demo = runDemo({ fixture: "gradient-grid", seed: 17, preset: "lagoon" });
  const manifest = parseManifest(demo.manifestBytes);
  assert.deepEqual(verifyBundle(manifest, new Map(Object.entries(demo.source))), {
    status: "verified",
    recipe: demo.recipe,
  });
  const changedSource = new Map(
    Object.entries({
      ...demo.source,
      "program.mjs": (demo.source["program.mjs"] ?? "").replace("Editable", "Altered!"),
    }),
  );
  assert.deepEqual(verifyBundle(manifest, changedSource), {
    status: "refused",
    reason: "file_bytes_differ",
  });
  assert.deepEqual(
    admitArtistRecipe(result.stdout, intent, () => false, manifest),
    {
      status: "refused",
      reason: "recipe_scope_denied",
    },
  );
  const bound = admitArtistRecipe(
    result.stdout,
    intent,
    (scope) =>
      scope.release === "sha256:16b51859421a11b7b2a83f0134edf8f638d4bd95a7627eda959bd4b2a4388225" &&
      scope.rights === `sha256:${"a".repeat(64)}` &&
      scope.budgetMs === 1000,
    manifest,
  );
  assert.equal(bound.status, "bound");
  assert.equal(bound.evidence.manifest, demo.manifest);
  assert.equal(bound.evidence.project, demo.project);
  assert.equal(bound.artistReview, "pending");
  const substituted = structuredClone(manifest);
  assert.ok(substituted.parameters[0]);
  substituted.parameters[0].value = 999;
  assert.deepEqual(
    admitArtistRecipe(result.stdout, intent, () => true, substituted),
    {
      status: "refused",
      reason: "recipe_controls_differ",
    },
  );
  assert.deepEqual(
    admitArtistRecipe(result.stdout.replace('"seed": 17', '"seed": 18'), intent, () =>
      assert.fail(),
    ),
    {
      status: "refused",
      reason: "recipe_digest_mismatch",
    },
  );
});
