import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeGlb } from "../../../bench/procedural-3d/src/gltf.ts";
import { inspectMesh } from "../../../bench/procedural-3d/src/mesh.ts";
import { pavilion, type Pavilion } from "../src/pavilion.ts";
import { PROFILES, type ProfileId } from "../src/profiles.ts";

const controls: Pavilion = {
  version: 1,
  profile: "renaissance",
  bays: 3,
  openness: 0.42,
  light: 0.4,
  wind: 0,
  claim: "fictional-art-study",
};
for (const id of Object.keys(PROFILES) as ProfileId[])
  test(`${id} fixed-footprint original study`, () => {
    const result = pavilion({ ...controls, profile: id });
    assert.deepEqual(result.footprint, { width: 8, depth: 8, clearWidth: 2.4 });
    assert.equal(result.openings.length, 6);
    assert.ok(result.openings.every((width) => width > 0));
    assert.ok(result.description.source.startsWith("https://"));
    assert.ok(result.cutGeometry.some(({ id, segments }) => id === "floor" && segments.length > 0));
    assert.ok(result.cut.every((id) => result.plan.some((node) => node.id === id)));
    assert.ok(result.objects.every((part) => inspectMesh(part.mesh).triangles > 0));
    assert.deepEqual(
      decodeGlb(result.glb.bytes).instances.map(({ id }) => id),
      result.objects.map(({ id }) => id),
    );
    assert.ok(
      result.path.every(
        ({ eye, near }) => Math.abs(eye[0]) < result.footprint.clearWidth / 2 && near > 0,
      ),
    );
  });
test("changing façade rhythm retains the room, openings remain bounded", () => {
  const before = pavilion({ ...controls, profile: "shoin" }),
    after = pavilion({ ...controls, profile: "shoin", openness: 0.72, wind: 0.3 });
  assert.deepEqual(before.room, after.room);
  assert.deepEqual(before.path, after.path);
  assert.notDeepEqual(before.openings, after.openings);
  assert.deepEqual(
    before.plan.map(({ id }) => id),
    after.plan.map(({ id }) => id),
  );
  assert.notEqual(before.glb.digest, after.glb.digest);
});
test("unsupported heritage claims and invalid module controls refuse", () => {
  assert.throws(() => pavilion({ ...controls, bays: 8 }), /invalid_pavilion_controls/u);
  assert.throws(
    () => pavilion({ ...controls, claim: "structural-certified" } as unknown as Pavilion),
    /invalid_pavilion_controls/u,
  );
});
