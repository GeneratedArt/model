import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import {
  projectEdges,
  rotated,
  section,
  simplex,
  spin,
  tesseract,
  type Vec4,
} from "../src/space.ts";
import { sliceAtlas } from "../src/proof.ts";

const normal = [0, 0, 0, 1] as const;
test("hypercube and simplex contain their explicit incidence tables", () => {
  const cube = tesseract(),
    s = simplex();
  assert.deepEqual(
    [cube.vertices.length, cube.edges.length, cube.faces.length, cube.cells.length],
    [16, 32, 24, 8],
  );
  assert.deepEqual(
    [s.vertices.length, s.edges.length, s.faces.length, s.cells.length],
    [5, 10, 10, 5],
  );
  for (const [a, b] of s.edges)
    assert.ok(Math.abs(distance(s.vertices[a], s.vertices[b]) - 2) < 1e-10);
});
const distance = (a: Vec4 | undefined, b: Vec4 | undefined) => {
  assert.ok(a && b);
  return Math.hypot(...a.map((x, i) => x - (b[i] ?? 0)));
};
test("central, coincident, tangent and exterior sections have stable ownership", () => {
  const cube = tesseract();
  const mid = section(cube, normal, 0),
    shifted = section(cube, normal, 0.2),
    outer = section(cube, normal, 0.5);
  assert.equal(mid.vertices.length, 8);
  assert.equal(mid.faces.length, 6);
  assert.deepEqual(
    mid.vertices.map(({ id }) => id),
    shifted.vertices.map(({ id }) => id),
  );
  for (const face of mid.faces) assert.equal(face.vertices.length, 4);
  assert.equal(outer.faces.length, 6);
  assert.deepEqual(outer.coincident, ["cell-3-1"]);
  assert.equal(section(cube, [0.5, 0.5, 0.5, 0.5], 1).vertices.length, 1);
  assert.equal(section(cube, normal, 0.6).vertices.length, 0);
  assert.throws(() => section(cube, [0, 0, 0, 0.5], 0), /invalid_section_plane/u);
});
test("all rotation planes preserve distances, and composition order is observable", () => {
  const cube = tesseract();
  const compound = [
    { plane: "xy", radians: 0.31 },
    { plane: "zw", radians: 0.79 },
    { plane: "xw", radians: 0.41 },
  ] as const;
  const turned = rotated(cube, compound);
  for (const [a, b] of cube.edges)
    assert.ok(
      Math.abs(
        distance(cube.vertices[a], cube.vertices[b]) -
          distance(turned.vertices[a], turned.vertices[b]),
      ) < 1e-10,
    );
  const point: Vec4 = [0.1, 0.2, 0.3, 0.4];
  assert.notDeepEqual(spin(point, compound), spin(point, [...compound].reverse()));
  assert.notEqual(spin(point, compound)[3], point[3]);
  for (const plane of ["xy", "xz", "xw", "yz", "yw", "zw"] as const)
    assert.ok(
      Math.abs(Math.hypot(...spin(point, [{ plane, radians: 0.7 }])) - Math.hypot(...point)) <
        1e-10,
    );
});
test("perspective clips before the eye and the atlas distinguishes reduced motion", () => {
  const c = tesseract();
  const picture = projectEdges(c, { kind: "perspective", eye: 0.55, near: 0.1 });
  assert.ok(picture.some(({ clipped }) => clipped));
  assert.ok(picture.every(({ a, b }) => [...a, ...b].every(Number.isFinite)));
  assert.throws(
    () => projectEdges(c, { kind: "perspective", eye: 0.55, near: 0 }),
    /invalid_four_camera/u,
  );
  assert.notEqual(
    sliceAtlas([0, 24, 49], { normal, reducedMotion: false, transparent: true }).svg,
    sliceAtlas([0, 24, 49], { normal, reducedMotion: true, transparent: true }).svg,
  );
});
test("independent Python 4D fixture agrees on incidence and W slices", (t) => {
  const checked = spawnSync("python3", ["-B", "bench/four-space/reference.py"], {
    encoding: "utf8",
    timeout: 10000,
  });
  if (checked.error && "code" in checked.error && checked.error.code === "ENOENT") {
    t.skip("python3 unavailable");
    return;
  }
  assert.equal(checked.status, 0, checked.stderr);
  const actual = JSON.parse(checked.stdout) as {
    incidence: number[];
    mid: Vec4[];
    boundary: Vec4[];
    exterior: Vec4[];
  };
  const c = tesseract();
  assert.deepEqual(actual.incidence, [16, 32, 24, 8]);
  assert.deepEqual(
    actual.mid.map(String).sort(),
    section(c, normal, 0)
      .vertices.map(({ p }) => String(p))
      .sort(),
  );
  assert.deepEqual(
    actual.boundary.map(String).sort(),
    section(c, normal, 0.5)
      .vertices.map(({ p }) => String(p))
      .sort(),
  );
  assert.deepEqual(actual.exterior, []);
});

test("oblique section points retain exact four-space incidence and oriented polygons", () => {
  const shape = rotated(tesseract(), [
    { plane: "xw", radians: 0.21 },
    { plane: "yz", radians: -0.49 },
  ]);
  const normal = [0.5, 0.5, 0.5, 0.5] as const;
  const sliced = section(shape, normal, 0.13);
  assert.ok(sliced.vertices.length > 5 && sliced.faces.length >= 4);
  assert.ok(
    sliced.vertices.every(
      ({ source }) => Math.abs(source.reduce((a, x) => a + 0.5 * x, 0) - 0.13) < 1e-9,
    ),
  );
  const map = new Map(sliced.vertices.map(({ id, p }) => [id, p]));
  for (const face of sliced.faces) {
    const points = face.vertices.map((id) => map.get(id));
    const [a, b, c] = points;
    assert.ok(a && b && c);
    const ux = b[0] - a[0],
      uy = b[1] - a[1],
      uz = b[2] - a[2],
      vx = c[0] - a[0],
      vy = c[1] - a[1],
      vz = c[2] - a[2];
    assert.ok(
      (uy * vz - uz * vy) * face.normal[0] +
        (uz * vx - ux * vz) * face.normal[1] +
        (ux * vy - uy * vx) * face.normal[2] >
        0,
    );
  }
});
