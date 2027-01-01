import assert from "node:assert/strict";
import { test } from "node:test";
import { compareScene, emitScene, makeScene, reviseScene, type Controls } from "../src/scene.ts";
import { sceneGlb, verifySceneGlb } from "../src/interchange.ts";

const base: Controls = {
  version: 1,
  form: "ring",
  count: 8,
  spacing: 0.6,
  scale: 0.4,
  time: 0.5,
  material: "paper",
};
for (const form of ["ring", "terrain", "ribbon"] as const) {
  test("editable native source for " + form, () => {
    const controls = { ...base, form };
    const scene = makeScene(controls);
    const project = emitScene(controls, "blender-python", "4.3");
    assert.ok(project.status === "generated");
    assert.equal(project.scene.digest, scene.digest);
    assert.equal(project.evidence.hostExecuted, null);
    assert.equal(project.interchange?.format, "glTF 2.0");
    assert.match(project.code, /obj\["stable_id"\] = spec\["id"\]/u);
    assert.equal(scene.objects.length, form === "ring" ? 8 : 1);
    assert.equal(
      scene.objects[0]?.vertices.length,
      form === "terrain" ? 64 : form === "ring" ? 8 : 16,
    );
    assert.ok(scene.expectedBounds.minimum.every(Number.isFinite));
    assert.deepEqual(compareScene(scene, structuredClone(scene.objects)).failures, []);
    const moved = reviseScene(controls, { base: scene.digest, field: "scale", value: 0.8 });
    assert.deepEqual(
      moved.retained,
      scene.objects.map(({ id }) => id),
    );
    assert.notDeepEqual(moved.scene.expectedBounds, scene.expectedBounds);
    const undone = reviseScene(moved.scene.controls, moved.inverse);
    assert.equal(undone.scene.digest, scene.digest);
  });

  test(
    "GLB readback for " + form + " preserves scene identities across a reversible scale edit",
    () => {
      const controls = { ...base, form };
      const scene = makeScene(controls);
      const artifact = sceneGlb(controls);
      const observed = verifySceneGlb(controls, artifact.bytes);
      assert.equal(observed.status, "matches");
      assert.equal(observed.nativeSceneExecuted, null);
      assert.ok(observed.triangleCount >= 14);
      assert.equal(artifact.meshCount, 1);
      assert.equal(observed.artifact, artifact.digest);
      const revision = reviseScene(controls, { base: scene.digest, field: "scale", value: 0.8 });
      const revisionArtifact = sceneGlb(revision.scene.controls);
      const revised = verifySceneGlb(revision.scene.controls, revisionArtifact.bytes);
      assert.equal(revised.status, "matches");
      assert.deepEqual(revised.ids, observed.ids);
      assert.notDeepEqual(revised.bounds, observed.bounds);
      assert.notEqual(verifySceneGlb(controls, revisionArtifact.bytes).status, "matches");
      const undone = reviseScene(revision.scene.controls, revision.inverse);
      assert.equal(sceneGlb(undone.scene.controls).digest, artifact.digest);
    },
  );
}

test("GLB readback detects material changes, truncated assets and restored topology", () => {
  const metal = sceneGlb({ ...base, material: "metal" });
  assert.deepEqual(verifySceneGlb(base, metal.bytes).failures, ["material_role"]);
  const fewer = sceneGlb({ ...base, count: 6 });
  assert.ok(verifySceneGlb(base, fewer.bytes).failures.includes("object_identity"));
  assert.throws(() => verifySceneGlb(base, metal.bytes.subarray(0, -4)), /invalid_glb_header/u);
});

test("a missing or altered transform, attribute or face is independently visible", () => {
  const scene = makeScene(base);
  const changed = scene.objects.map((object, index) =>
    index === 0
      ? {
          ...object,
          position: [1, 0, 0] as const,
          faces: [],
          material: "ink" as const,
        }
      : object,
  );
  assert.deepEqual(compareScene(scene, changed).failures, [
    "material_role",
    "topology",
    "transform",
    "world_geometry",
  ]);
  assert.deepEqual(compareScene(scene, scene.objects.slice(1)).failures, ["object_identity"]);
  assert.throws(
    () => reviseScene(base, { base: "outdated", field: "scale", value: 0.8 }),
    /stale_scene_edit/u,
  );
});

test("Geometry Nodes exposes the ring controls and VEX scopes the edit to point height", () => {
  const nodes = emitScene(base, "geometry-nodes", "4.3");
  assert.ok(nodes.status === "generated");
  assert.match(nodes.code, /GeometryNodeInstanceOnPoints/u);
  assert.match(nodes.code, /"Spacing", "NodeSocketFloat"/u);
  const terrain = { ...base, form: "terrain" } as const;
  const vex = emitScene(terrain, "vex", "20.5");
  assert.ok(vex.status === "generated");
  assert.match(vex.code, /@P.y = sin/u);
  assert.ok(vex.losses.includes("host_geometry_required"));
  assert.equal(vex.interchange, null);
  assert.equal(vex.qualification, "research_only");
  assert.equal(emitScene(terrain, "geometry-nodes", "4.3").status, "blocked");
  assert.equal(emitScene(base, "vex", "20.5").status, "blocked");
  assert.equal(emitScene(base, "blender-python", "other-version").status, "blocked");
  assert.throws(
    () => makeScene({ ...base, file: "external.blend" } as Controls),
    /invalid_scene_controls/u,
  );
});
