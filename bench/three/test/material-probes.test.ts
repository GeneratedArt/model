import assert from "node:assert/strict";
import { test } from "node:test";
import { judgeMaterialStages, type StageSamples } from "../src/material-probes.ts";

const sample: StageSamples = {
  litPixels: [
    [28, 28, 28, 255],
    [142, 142, 142, 255],
  ],
  withoutShadow: [142, 142, 142, 255],
  mip: [128, 0, 128, 255],
  unfiltered: [0, 0, 255, 255],
  before: [51, 102, 153, 255],
  after: [77, 51, 153, 255],
  dark: [0, 0, 0, 255],
  environment: [75, 75, 75, 255],
};
test("synthetic negative controls detect missing stages independently", () => {
  assert.deepEqual(judgeMaterialStages(sample), {
    shadow: true,
    mipmap: true,
    postprocess: true,
    environment: true,
  });
  assert.equal(judgeMaterialStages({ ...sample, mip: sample.unfiltered }).mipmap, false);
  assert.equal(judgeMaterialStages({ ...sample, after: sample.before }).postprocess, false);
  assert.equal(judgeMaterialStages({ ...sample, environment: sample.dark }).environment, false);
  assert.equal(
    judgeMaterialStages({ ...sample, withoutShadow: sample.litPixels[0] }).shadow,
    false,
  );
});
