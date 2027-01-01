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

test("paired arch centres satisfy independent radial geometry and preserve a common floor", async () => {
  const { archCenterline } = await import("../src/pavilion.ts");
  const path = archCenterline(1.2, 1.8, 0.8);
  assert.equal(path.length, 25);
  for (const [x, y] of path) {
    const center = x > 0 ? -0.8 : 0.8;
    assert.ok(Math.abs((x - center) ** 2 + (y - 1.8) ** 2 - 4) < 1e-10);
  }
  assert.ok(path.slice(1).every(([x], index) => x < path[index]![0]));
  assert.equal(path[12]![0], 0);
  assert.throws(() => archCenterline(0.2, 2, 2), /invalid_arch_profile/u);
  const rounded = pavilion({ ...controls, profile: "romanesque" });
  const pointed = pavilion({ ...controls, profile: "gothic" });
  assert.deepEqual(rounded.room, pointed.room);
  assert.notDeepEqual(rounded.cutGeometry, pointed.cutGeometry);
});

test("controlled ornament, fold and section edits preserve the circulation geometry", () => {
  const base = pavilion({ ...controls, profile: "parametric", ornament: 0.2, curvature: 0.2 });
  const edit = pavilion({
    ...controls,
    profile: "parametric",
    ornament: 0.8,
    curvature: 0.8,
    cutAt: 0.31,
    wind: 0.7,
  });
  assert.deepEqual(base.room, edit.room);
  assert.deepEqual(base.path, edit.path);
  assert.deepEqual(
    base.plan.map(({ id }) => id),
    edit.plan.map(({ id }) => id),
  );
  assert.notEqual(base.glb.digest, edit.glb.digest);
  assert.equal(base.glb.textureCount, 1);
  assert.notDeepEqual(base.cutGeometry, edit.cutGeometry);
  for (const entry of edit.elevation) assert.ok(edit.plan.some((other) => other.id === entry.id));
  const folds = edit.plan.filter(({ id }) => id.startsWith("fold-"));
  for (const left of folds)
    for (const right of folds) {
      if (left.id >= right.id || left.id.split("-")[1] !== right.id.split("-")[1]) continue;
      assert.ok(left.span[3]! <= right.span[1]! || right.span[3]! <= left.span[1]!);
    }
});
