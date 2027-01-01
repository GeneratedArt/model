import assert from "node:assert/strict";
import { test } from "node:test";
import { compositionTile, exportComposition } from "../src/composition.ts";
import { GOLDEN_COMPOSITION, goldenRaster } from "../src/browser-proof.ts";
import { proofTile, type Art } from "../src/vector.ts";
import { composeType, typeProof } from "../src/type.ts";

test("vector composition metrics refer to positions and ink, and palette edits preserve geometry", () => {
  const vector = exportComposition(GOLDEN_COMPOSITION);
  const recoloured = exportComposition({
    ...GOLDEN_COMPOSITION,
    palette: ["#132330", "#224433", "#ffac45"],
  });
  assert.equal(vector.geometry, recoloured.geometry);
  assert.notEqual(vector.artifact, recoloured.artifact);
  assert.equal(vector.metrics.negativeSpaceShare, 1 - 92 / 384);
  assert.equal(vector.metrics.mirrorSymmetric, false);
  assert.equal(vector.metrics.horizontalCentroid, (92 * 12 - 16 * 2) / 92 / 24);
  assert.equal(vector.printReady, false);
  assert.match(vector.svg, /viewBox="0 0 24 16"/u);
  assert.match(vector.svg, /id="focal-mark"/u);
  assert.throws(
    () => exportComposition({ ...GOLDEN_COMPOSITION, symmetry: "bilateral" }),
    /invalid_composition_controls/u,
  );
  assert.throws(
    () =>
      exportComposition({ ...GOLDEN_COMPOSITION, palette: ["#132330", "external()", "#ffac45"] }),
    /invalid_composition_controls/u,
  );
});

for (const dpi of [96, 240, 600] as const) {
  test(`DPI ${dpi} overlapping tiles match the independently authored whole-frame reference`, () => {
    const expected = goldenRaster(dpi);
    const whole = compositionTile(GOLDEN_COMPOSITION, dpi, {
      x: 0,
      y: 0,
      width: expected.width,
      height: expected.height,
    });
    assert.deepEqual(whole.rgba, expected.rgba);
    const edge = Math.floor(dpi / 2) - 1;
    const seamLeft = compositionTile(
      GOLDEN_COMPOSITION,
      dpi,
      { x: edge - 20, y: 0, width: 20, height: expected.height },
      3,
    );
    const seamRight = compositionTile(
      GOLDEN_COMPOSITION,
      dpi,
      { x: edge, y: 0, width: 20, height: expected.height },
      3,
    );
    for (const tile of [seamLeft, seamRight]) {
      for (let y = 0; y < tile.height; y++) {
        const row = tile.rgba.subarray(y * tile.width * 4, (y + 1) * tile.width * 4);
        const offset = (y * expected.width + tile.x) * 4;
        assert.deepEqual(row, expected.rgba.subarray(offset, offset + tile.width * 4));
      }
    }
  });
}

test("open strokes contribute to technical raster proofs and cannot extend past butt caps", () => {
  const art: Art = {
    version: 1,
    page: [10, 10],
    bleed: 0,
    fill: "evenodd",
    ink: "#241c22",
    transform: [2, 0, 0, 2, 0, 0],
    iccDigest: null,
    paths: [
      { id: "fine-line", start: [1, 1], closed: false, segments: [{ kind: "line", to: [3, 1] }] },
    ],
  };
  const dpi = 254;
  const tile = proofTile(art, dpi, { x: 10, y: 15, width: 60, height: 15 }, 0);
  const at = (x: number, y: number) => tile.mask[(y - 15) * tile.width + x - 10];
  assert.equal(at(20, 19), 255);
  assert.equal(at(59, 20), 255);
  assert.equal(at(19, 19), 0);
  assert.equal(at(60, 20), 0);
  assert.equal(at(20, 25), 0);
});

test("editable type outlines reserve headroom for the fixture's combining acute", () => {
  const proof = typeProof([{ direction: "ltr", text: "E\u0301" }], {
    size: 20,
    revision: 1,
    mode: "outline",
    licensed: true,
  });
  assert.equal(proof.placements[0]?.baseline, 16);
  assert.match(proof.outlineSvg ?? "", /viewBox="0 -3 /u);
  assert.match(proof.outlineSvg ?? "", /M\.26 -\.78/u);
  assert.match(proof.outlineDigest ?? "", /^sha256:/u);
});

test("typographic composition preserves independent measures, marks and run direction", () => {
  const lines = [
    { runs: [{ direction: "ltr", text: "AVE\u0301" }], size: 18, align: "center" },
    { runs: [{ direction: "rtl", text: "אב" }], size: 12, align: "end" },
  ] as const;
  const type = composeType(lines, { width: 90, margin: 6, gap: 4, licensed: true });
  assert.ok(Math.abs((type.lines[0]?.baseline ?? NaN) - 23.1) < 1e-12);
  assert.ok(Math.abs((type.lines[1]?.baseline ?? NaN) - 43.9) < 1e-12);
  assert.deepEqual(
    type.lines[1]?.glyphs.map((g) => g.character),
    ["ב", "א"],
  );
  assert.ok(type.lines[0]?.glyphs.at(-1)?.combining);
  assert.match(type.svg, /id="line-2"/u);
  assert.throws(
    () => composeType(lines, { width: 30, margin: 6, gap: 4, licensed: true }),
    /type_line_overflow/u,
  );
});
