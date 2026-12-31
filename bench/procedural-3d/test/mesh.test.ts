import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeGlb, encodeGlb } from "../src/gltf.ts";
import {
  box,
  inspectMesh,
  instanceField,
  lathe,
  matte,
  surface,
  sweep,
  type Instance,
  type Material,
  type Mesh,
} from "../src/mesh.ts";
import { compareRasters } from "../../../packages/artwork-manifest/src/replay.ts";

const cases: readonly [string, Mesh, Mesh][] = [
  [
    "swept-arch",
    sweep(
      [
        [-1, 0],
        [0, 1.3],
        [1, 0],
      ],
      0.13,
      18,
    ),
    sweep(
      [
        [-1, 0],
        [0, 1.4],
        [1, 0],
      ],
      0.13,
      18,
    ),
  ],
  [
    "spun-vessel",
    lathe(
      [
        [0.5, -1],
        [0.8, 0],
        [0.67, 1],
      ],
      24,
    ),
    lathe(
      [
        [0.51, -1],
        [0.8, 0],
        [0.67, 1],
      ],
      24,
    ),
  ],
  ["surface", surface(2, 0.2, 24, 7), surface(2, 0.2, 24, 8)],
  ["finite-slab", box([1, 1, 1]), box([1.1, 1, 1])],
];
for (const [id, mesh, revised] of cases)
  test(`${id} parameter edits and glTF round trip`, () => {
    const metric = inspectMesh(mesh);
    const scene = [{ id, mesh, material: matte, offset: [0.5, 1, 2] }] as const;
    const encoded = encodeGlb(scene, true);
    const restored = decodeGlb(encoded.bytes);
    const copy = restored.instances[0];
    assert.ok(copy);
    assert.equal(copy.id, id);
    assert.deepEqual(copy.offset, scene[0].offset);
    assert.deepEqual(copy.material, matte);
    assert.deepEqual(copy.mesh.indices, mesh.indices);
    assert.equal(inspectMesh(copy.mesh).triangles, metric.triangles);
    assert.equal(encodeGlb(scene, true).digest, encoded.digest);
    assert.notEqual(encodeGlb([{ ...scene[0], mesh: revised }], true).digest, encoded.digest);
    assert.ok(
      mesh.positions.every((p, i) =>
        p.every((x, j) => Math.abs(x - (copy.mesh.positions[i]?.[j] ?? Infinity)) < 1e-6),
      ),
    );
  });
test("instance templates share a mesh payload and retain identities", () => {
  const parts = instanceField(32, 21, 0.8);
  const glb = encodeGlb(parts, true);
  assert.equal(glb.meshCount, 1);
  assert.equal(glb.drawCalls, 32);
  assert.ok(glb.losses.includes("procedural_history_baked"));
  assert.deepEqual(
    decodeGlb(glb.bytes).instances.map(({ id }) => id),
    parts.map(({ id }) => id),
  );
});
test("distinct diagnostics for bad indices, normals, UVs and transfer", () => {
  const mesh = surface(2, 0.2, 24, 7);
  assert.throws(
    () => inspectMesh({ ...mesh, indices: [120_000, ...mesh.indices.slice(1)] }),
    /invalid_index/u,
  );
  assert.throws(
    () => inspectMesh({ ...mesh, normals: mesh.normals.map(([x, y, z]) => [-x, -y, -z]) }),
    /inverted_winding_or_normal/u,
  );
  assert.throws(
    () => inspectMesh({ ...mesh, uv: [[1, 0], ...mesh.uv.slice(1)] }),
    /uv_seam_crossing/u,
  );
  assert.throws(
    () =>
      encodeGlb(
        [
          {
            id: "bad",
            mesh,
            offset: [0, 0, 0],
            material: { ...matte, colorSpace: "srgb" } as unknown as Material,
          },
        ],
        true,
      ),
    /material_transfer_or_range/u,
  );
});
function altered(bytes: Buffer, edit: (data: Record<string, unknown>) => void) {
  const size = bytes.readUInt32LE(12);
  const json = JSON.parse(bytes.toString("utf8", 20, 20 + size)) as Record<string, unknown>;
  edit(json);
  const body = Buffer.from(JSON.stringify(json));
  const size2 = Math.ceil(body.length / 4) * 4;
  const header = Buffer.from(bytes.subarray(0, 20));
  const suffix = bytes.subarray(20 + size);
  header.writeUInt32LE(size2, 12);
  header.writeUInt32LE(20 + size2 + suffix.length, 8);
  return Buffer.concat([header, body, Buffer.alloc(size2 - body.length, 0x20), suffix]);
}
test("restricted GLB parser rejects external URIs, extension requirements and truncated data", () => {
  const fixture: Instance = {
    id: "round",
    mesh: box([1, 1, 1]),
    material: matte,
    offset: [0, 0, 0],
  };
  const { bytes } = encodeGlb([fixture], true);
  assert.throws(
    () =>
      decodeGlb(
        altered(bytes, (d) => {
          d["buffers"] = [{ uri: "https://example.invalid/blob" }];
        }),
      ),
    /external_gltf_buffer/u,
  );
  assert.throws(
    () =>
      decodeGlb(
        altered(bytes, (d) => {
          d["extensionsRequired"] = ["KHR_draco_mesh_compression"];
        }),
      ),
    /unsupported_gltf_extension/u,
  );
  assert.throws(() => decodeGlb(bytes.subarray(0, bytes.length - 1)), /invalid_glb_header/u);
  assert.doesNotThrow(() =>
    compareRasters(new Uint8Array([0, 2, 0, 255]), new Uint8Array([0, 2, 0, 255]), 0),
  );
});
