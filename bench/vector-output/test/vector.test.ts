import assert from "node:assert/strict";
import { test } from "node:test";
import {
  contains,
  editableSvg,
  expandStroke,
  intersectsSelf,
  normalize,
  plotter,
  proofTile,
  type Art,
  type Path,
} from "../src/vector.ts";
import { typeProof } from "../src/type.ts";

function square(id: string, x: number, y: number, n: number): Path {
  return {
    id,
    start: [x, y],
    closed: true,
    segments: [
      { kind: "line", to: [x + n, y] },
      { kind: "line", to: [x + n, y + n] },
      { kind: "line", to: [x, y + n] },
    ],
  };
}
const base: Art = {
  version: 1,
  page: [24, 18],
  bleed: 1,
  fill: "evenodd",
  ink: "#368c73",
  transform: [1, 0, 0, 1, 0, 0],
  paths: [square("outer", 1, 1, 12), square("inner", 4, 4, 3)],
  iccDigest: null,
};
test("evenodd and nonzero preserve the winding rule on a same-direction hole", () => {
  const geometry = normalize(base);
  assert.equal(contains(geometry.contours, [5, 5], "evenodd"), false);
  assert.equal(contains(geometry.contours, [5, 5], "nonzero"), true);
  assert.equal(contains(geometry.contours, [3, 3], "evenodd"), true);
  assert.deepEqual(geometry.bounds, [1, 1, 13, 13]);
});
test("curve source stays editable and adaptive preview meets the declared bounds", () => {
  const curve: Path = {
    id: "wave",
    start: [0, 0],
    closed: false,
    segments: [
      { kind: "quadratic", control: [4, 8], to: [8, 0] },
      { kind: "cubic", first: [9, 0], second: [11, 0], to: [12, 0] },
    ],
  };
  const art = { ...base, paths: [curve] },
    proof = editableSvg(art);
  assert.deepEqual(normalize(art, 0.01).bounds, [0, 0, 12, 4]);
  assert.match(proof.svg, /Q4 8 8 0 C9 0 11 0 12 0/u);
  assert.equal(proof.status, "vector-proof");
});
test("reflection flips winding consistently and keeps a plotter order", () => {
  const art = { ...base, transform: [-1, 0, 0, 1, 20, 0] as const };
  const geometry = normalize(art);
  assert.equal(contains(geometry.contours, [15, 5], "evenodd"), false);
  assert.equal(contains(geometry.contours, [17, 3], "evenodd"), true);
  assert.deepEqual(plotter(art).order, ["outer", "inner"]);
  assert.equal(plotter(art).length, 60);
});
test("proper self-intersection is identified and a butt stroke has physical width", () => {
  const loop: Path = {
    id: "crossing",
    start: [0, 0],
    closed: true,
    segments: [
      { kind: "line", to: [10, 10] },
      { kind: "line", to: [0, 10] },
      { kind: "line", to: [10, 0] },
    ],
  };
  const p = normalize({ ...base, paths: [loop] }).contours[0];
  assert.ok(p);
  assert.equal(intersectsSelf(p), true);
  assert.deepEqual(expandStroke([0, 5], [20, 5], 0.2), [
    [0, 5.1],
    [20, 5.1],
    [20, 4.9],
    [0, 4.9],
  ]);
});
test("tiled fine geometry preserves the same overlap at two resolutions", () => {
  for (const dpi of [72, 144]) {
    const a = proofTile(base, dpi, { x: 10, y: 12, width: 12, height: 10 }, 2),
      b = proofTile(base, dpi, { x: 22, y: 12, width: 14, height: 10 }, 2);
    for (let i = 0; i < a.height; i++)
      assert.deepEqual(
        a.mask.slice(i * a.width + 12, i * a.width + 16),
        b.mask.slice(i * b.width, i * b.width + 4),
      );
  }
});
test("overlay clipping does not paint outside the page", () => {
  const outside = { ...base, paths: [square("overflow", -3, -2, 7)] };
  const tile = proofTile(outside, 100, { x: 0, y: 0, width: 8, height: 8 }, 2);
  assert.ok(tile.mask.slice(0, 2 * tile.width).every((x) => x === 0));
  assert.match(editableSvg(outside).svg, /clip-path="url\(#crop\)"/u);
});
test("pinned glyph metrics include kerning, a combining accent and explicit RTL", () => {
  const proof = typeProof(
    [
      { direction: "ltr", text: "AVE\u0301" },
      { direction: "rtl", text: "אב" },
    ],
    { size: 10, revision: 1, mode: "layout", licensed: true },
  );
  assert.equal(proof.placements[1]?.x, 6.3999999999999995);
  assert.equal(proof.placements[2]?.combining, true);
  assert.deepEqual(
    proof.placements.slice(-2).map(({ character }) => character),
    ["ב", "א"],
  );
});
test("malformed coordinates, missing glyphs, embedding rights and an oversized proof refuse", () => {
  assert.throws(
    () => normalize({ ...base, ink: "url(https://example.invalid/x)" }),
    /invalid_vector_art/u,
  );
  assert.throws(
    () =>
      typeProof([{ direction: "ltr", text: "Z" }], {
        size: 10,
        revision: 1,
        mode: "outline",
        licensed: true,
      }),
    /missing_fixture_glyph/u,
  );
  assert.throws(
    () =>
      typeProof([{ direction: "ltr", text: "AV" }], {
        size: 10,
        revision: 1,
        mode: "embed",
        licensed: false,
      }),
    /font_rights_missing/u,
  );
  assert.throws(
    () => proofTile(base, 300, { x: 0, y: 0, width: 3000, height: 3000 }, 0),
    /vector_tile_budget/u,
  );
});

test("cleared original glyphs return editable outline paths", () => {
  const marked = typeProof([{ direction: "ltr", text: "E\u0301" }], {
    size: 10,
    revision: 1,
    mode: "outline",
    licensed: true,
  });
  assert.match(marked.outlineSvg ?? "", /M\.26 -\.78/u);
  assert.doesNotMatch(marked.outlineSvg ?? "", /<text|@font-face/u);
});
