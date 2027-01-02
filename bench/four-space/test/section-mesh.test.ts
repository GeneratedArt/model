import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeGlb, encodeGlb } from "../../procedural-3d/src/gltf.ts";
import { matte } from "../../procedural-3d/src/mesh.ts";
import { meshSection } from "../src/section-mesh.ts";
import { section, tesseract } from "../src/space.ts";

test("a central hypercube cut yields a 12 triangle cube with outward normals and a closed boundary", () => {
  const cut = section(tesseract(), [0, 0, 0, 1], 0.125);
  assert.equal(cut.vertices.length, 8);
  assert.ok(cut.vertices.every(({ source: p }) => p[3] === 0.125));
  const { mesh, metrics, edgeCount, faceRuns } = meshSection(cut);
  assert.equal(edgeCount, 12);
  assert.equal(faceRuns.length, 6);
  assert.equal(metrics.triangles, 12);
  assert.deepEqual(metrics.bounds, { lo: [-0.5, -0.5, -0.5], hi: [0.5, 0.5, 0.5] });
  const restored = decodeGlb(
    encodeGlb([{ id: "cut", mesh, offset: [0, 0, 0], material: matte }], true).bytes,
  );
  const part = restored.instances[0];
  assert.equal(part?.id, "cut");
  assert.deepEqual(part.mesh.positions, mesh.positions);
  assert.deepEqual(part.mesh.normals, mesh.normals);
  assert.deepEqual(part.mesh.indices, mesh.indices);
});

test("glTF section meshing rejects a removed face, a tangent slice and an empty section", () => {
  const cut = section(tesseract(), [0, 0, 0, 1], 0);
  assert.throws(() => meshSection({ ...cut, faces: cut.faces.slice(1) }), /open_section_boundary/u);
  assert.throws(() => meshSection(section(tesseract(), [0, 0, 0, 1], 0.5)), /non_solid_section/u);
  assert.throws(() => meshSection(section(tesseract(), [0, 0, 0, 1], 0.6)), /non_solid_section/u);
});
