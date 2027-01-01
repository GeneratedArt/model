import assert from "node:assert/strict";
import { test } from "node:test";
import { parseManifest, recipeDigest } from "../../../packages/artwork-manifest/src/index.ts";
import { rasterReference } from "../../../packages/visual-program/src/reference.ts";
import { runDemo, verifyDemo } from "../src/pipeline.ts";

const fixture = { fixture: "gradient-grid", seed: 17, preset: "lagoon" } as const;

test("compiles, renders, replays twice and undoes a scoped edit", () => {
  const result = runDemo(fixture);
  assert.equal(verifyDemo(result), true);
  assert.equal(verifyDemo({ ...result, recipe: "substituted" }), false);
  assert.deepEqual(result.replays, [
    { outcome: "pass", reasons: [] },
    { outcome: "pass", reasons: [] },
  ]);
  assert.equal(result.edit.lockedCentre, true);
  assert.equal(result.edit.undoRestored, true);
  assert.ok(result.edit.overlay?.pixels);
  const manifest = parseManifest(result.manifestBytes);
  assert.equal(manifest.status, "draft");
  assert.equal(manifest.token, null);
  assert.equal(manifest.intentApproval.status, "pending");
  assert.equal(recipeDigest(manifest), result.recipe);
  assert.equal(result.artistReview, "pending");
  const other = runDemo({ ...fixture, seed: 18 });
  assert.notEqual(other.frames[0]?.rgbaDigest, result.frames[0]?.rgbaDigest);
  assert.equal(other.edit.lockedCentre, true);
});

test("rights denial performs zero render calls", () => {
  assert.throws(
    () => runDemo(fixture, { authorize: () => false, render: () => assert.fail() }),
    /fixture_rights_denied/u,
  );
  assert.throws(() => runDemo({ ...fixture, fixture: "eval-source" }), /invalid_fixture_request/u);
});

test("a modified decoded pixel fails the fixture replay", () => {
  const result = runDemo(fixture, {
    authorize: () => true,
    render: (() => {
      let calls = 0;
      return (program, frame) => {
        const raster = rasterReference(program, frame);
        if (++calls === 4) raster.rgba[0] = 255;
        return raster;
      };
    })(),
  });
  assert.deepEqual(result.replays[0], { outcome: "fail", reasons: ["pixels_differ"] });
});
