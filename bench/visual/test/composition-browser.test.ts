import assert from "node:assert/strict";
import { test } from "node:test";
import { compositionMatrix } from "../src/composition-matrix.ts";

test(
  "three fresh exact replays at both DPRs, independent SVG proofs and Three material readbacks",
  {
    skip:
      process.env["GART_RUN_COMPOSITION_MATRIX"] === "1"
        ? false
        : "opt-in sandboxed Chromium fixture lane",
  },
  async () => {
    const report = await compositionMatrix();
    assert.equal(report.status, "matched", JSON.stringify(report).slice(-6000));
    assert.equal(report.replays.length, 6);
    assert.deepEqual(
      report.vectors.map((proof) => [proof.dpi, proof.exact]),
      [
        [96, true],
        [240, true],
        [600, true],
      ],
    );
    assert.equal(report.materials.status, "matched");
    assert.equal(report.canvasProfile.status, "matched");
  },
);
