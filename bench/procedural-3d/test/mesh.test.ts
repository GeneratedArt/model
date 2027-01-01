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

test("authored texture bytes, tangent frames and local yaw survive restricted GLB interchange", async () => {
  const { foldedPanel } = await import("../src/mesh.ts");
  const { withTangents } = await import("../src/tangents.ts");
  const { wovenTexture, inspectBaseTexture } = await import("../src/texture.ts");
  const { placePoint } = await import("../src/vector.ts");
  const texture = wovenTexture({
    size: 32,
    repeats: 4,
    ground: [0.12, 0.15, 0.24],
    thread: [0.8, 0.5, 0.18],
  });
  const mesh = withTangents(foldedPanel(1.1, 2.2, 0.14, 3, 0));
  const parts: readonly Instance[] = [
    {
      id: "woven-one",
      mesh,
      offset: [0, 0.4, 0],
      yaw: Math.PI / 3,
      material: { ...matte, baseTexture: texture },
    },
    {
      id: "woven-two",
      mesh,
      offset: [2, 0.4, 1],
      yaw: -0.5,
      material: { ...matte, baseTexture: texture },
    },
  ];
  const result = encodeGlb(parts, true);
  assert.equal(result.meshCount, 1);
  assert.equal(result.textureCount, 1);
  const [copy] = decodeGlb(result.bytes).instances;
  assert.ok(copy?.material.baseTexture && copy.mesh.tangents && mesh.tangents);
  assert.deepEqual(inspectBaseTexture(copy.material.baseTexture), inspectBaseTexture(texture));
  assert.ok(Math.abs((copy.yaw ?? 0) - Math.PI / 3) < 1e-12);
  for (const [i, local] of mesh.positions.entries()) {
    const expected = placePoint(local, parts[0]!.offset, parts[0]!.yaw);
    const actual = placePoint(copy.mesh.positions[i]!, copy.offset, copy.yaw);
    assert.ok(expected.every((p, axis) => Math.abs(p - (actual[axis] ?? Infinity)) < 1e-5));
  }
  assert.throws(
    () => inspectMesh({ ...mesh, tangents: mesh.tangents!.map(() => [0, 0, 1, 0]) }),
    /invalid_mesh_tangent/u,
  );
  assert.throws(
    () =>
      encodeGlb(
        [
          {
            ...parts[0]!,
            material: {
              ...matte,
              baseTexture: { ...texture, colorSpace: "linear" } as unknown as typeof texture,
            },
          },
        ],
        true,
      ),
    /texture_transfer_or_budget/u,
  );
  assert.throws(
    () =>
      decodeGlb(
        altered(result.bytes, (doc) => {
          (doc["images"] as Record<string, unknown>[])[0]!["uri"] =
            "https://example.invalid/fixture.png";
        }),
      ),
    /external_gltf_image/u,
  );
  assert.throws(
    () =>
      decodeGlb(
        altered(result.bytes, (doc) => {
          (doc["images"] as Record<string, unknown>[])[0]!["mimeType"] = "image/ktx2";
        }),
      ),
    /unsupported_gltf_image/u,
  );
});

test("bounded cameras see 3D geometry and matte optics retain a shadow and linear transfer", async () => {
  const { cameraEvidence, daylight, diffuseReference, turntable } = await import("../src/rig.ts");
  const scene: readonly Instance[] = [
    { id: "cube", mesh: box([2, 1, 1]), material: matte, offset: [1, 2, 3] },
  ];
  const poses = turntable(scene);
  for (const pose of poses) {
    const proof = cameraEvidence(scene, pose, 4 / 3);
    assert.equal(proof.depthClipped + proof.outsideFrame, 0);
  }
  assert.ok(cameraEvidence(scene, { ...poses[0]!, far: 0.5 }, 4 / 3).depthClipped > 0);
  assert.throws(
    () => cameraEvidence(scene, { ...poses[0]!, target: poses[0]!.eye }, 4 / 3),
    /invalid_scene_camera/u,
  );
  const material = [0.25, 0.5, 0.75] as const;
  const lit = diffuseReference(daylight.towardsKey, material, daylight, 1);
  const shadow = diffuseReference(daylight.towardsKey, material, daylight, 0);
  const back = diffuseReference(
    daylight.towardsKey.map((x) => -x) as unknown as typeof material,
    material,
    daylight,
    1,
  );
  assert.ok(lit.every((channel, i) => channel > shadow[i]!));
  assert.deepEqual(shadow, back);
  assert.deepEqual(shadow, [0.065, 0.16, 0.3375]);
});

test("section clipping interpolates continuous UVs and keeps retained geometry on one side", async () => {
  const { cutaway } = await import("../src/section.ts");
  const { placePoint } = await import("../src/vector.ts");
  const part: Instance = {
    id: "original",
    mesh: box([1, 1, 1]),
    material: matte,
    offset: [0, 0, 0],
    yaw: 0.7,
  };
  const away: Instance = { ...part, id: "removed", offset: [0, 0, 3] };
  const cut = cutaway([part, away], 0.12);
  assert.deepEqual(cut.omitted, ["removed"]);
  assert.deepEqual(
    cut.instances.map((piece) => piece.id),
    ["original"],
  );
  const retained = cut.instances[0]!;
  assert.ok(
    retained.mesh.positions.every(
      (p) => placePoint(p, retained.offset, retained.yaw)[2] <= 0.12 + 1e-10,
    ),
  );
  assert.ok(retained.mesh.positions.some((p) => Math.abs(p[2] - 0.12) < 1e-10));
  assert.equal(decodeGlb(encodeGlb(cut.instances, true).bytes).instances[0]?.id, "original");
});

test("repair a single damaged face from the authored recipe while preserving the other channels", () => {
  const mesh = surface(2, 0.35, 18, 19);
  const damaged = { ...mesh, indices: [90000, ...mesh.indices.slice(1)] };
  assert.throws(() => inspectMesh(damaged), /invalid_index/u);
  const repaired = {
    ...damaged,
    indices: [...mesh.indices.slice(0, 3), ...damaged.indices.slice(3)],
  };
  assert.deepEqual(inspectMesh(repaired), inspectMesh(mesh));
  assert.equal(repaired.positions, damaged.positions);
  assert.equal(repaired.normals, damaged.normals);
  assert.deepEqual(repaired.indices.slice(3), damaged.indices.slice(3));
});
