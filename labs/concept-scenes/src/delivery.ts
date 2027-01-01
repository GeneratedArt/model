import { sha256 } from "../../../packages/contracts/src/index.ts";
import { decodeGlb } from "../../../bench/procedural-3d/src/gltf.ts";
import { cameraEvidence, daylight, turntable } from "../../../bench/procedural-3d/src/rig.ts";
import type { Vec3 } from "../../../bench/procedural-3d/src/vector.ts";
import { assemble, type SemanticScene } from "./scene.ts";
import { multiView } from "./proof.ts";

export function deliverScene(scene: SemanticScene) {
  const compiled = assemble(scene);
  if (compiled.status === "blocked") return compiled;
  const proof = multiView(compiled.instances);
  const cameras = turntable(compiled.instances);
  const restored = decodeGlb(compiled.glb.bytes);
  const readback = multiView(restored.instances);
  return {
    ...compiled,
    parameters: scene.nodes.map(({ id, form, size, parent, position, yaw, material, locked }) => ({
      id,
      form,
      size,
      parent,
      position,
      yaw,
      material,
      locked,
    })),
    proof,
    readback,
    cameras,
    bookmarks: cameras.filter((_pose, i) => i % 3 === 0),
    cameraTests: cameras.map((camera) => cameraEvidence(restored.instances, camera, 4 / 3)),
    lightRig: daylight,
    proceduralHistory: "editable-scene-only" as const,
  };
}

interface FixtureAuthorization {
  readonly approval: "synthetic-original-offline-fixture";
  readonly brief: string;
  readonly digest: string;
  readonly bounds: Vec3;
}

/** Admission for an independently produced local fixture. No generator or retrieval is called. */
export function compareObjectFixture(
  scene: SemanticScene,
  bytes: Uint8Array,
  authorization: FixtureAuthorization,
) {
  if (
    (authorization.approval as unknown) !== "synthetic-original-offline-fixture" ||
    authorization.brief !== scene.approvedBrief ||
    authorization.digest !== sha256(bytes) ||
    bytes.byteLength > 4 * 1024 * 1024 ||
    !authorization.bounds.every((n) => Number.isFinite(n) && n > 0 && n <= 20)
  )
    throw new Error("unapproved_object_fixture");
  const [part, ...others] = decodeGlb(bytes).instances;
  if (!part || others.length > 0 || part.offset.some((v) => v !== 0) || part.yaw !== undefined)
    throw new Error("object_fixture_local_basis");
  for (const p of part.mesh.positions)
    if (p.some((x, i) => Math.abs(x) > (authorization.bounds[i] ?? 0) / 2 + 1e-7))
      throw new Error("object_fixture_bounds");
  const original = assemble(scene);
  if (original.status === "blocked") throw new Error("invalid_baseline_scene");
  const viewMetrics = (proof: ReturnType<typeof multiView>) =>
    proof.views.map(({ view, counts }) => ({
      view,
      paintedPixels: [...counts.values()].reduce((a, b) => a + b, 0),
    }));
  return {
    provenance: "authored-offline-fixture" as const,
    evidenceClass: "synthetic" as const,
    generatorExecution: "unmeasured" as const,
    candidate: {
      id: part.id,
      triangles: part.mesh.indices.length / 3,
      views: viewMetrics(multiView([part])),
    },
    baseline: original.instances.map((item) => ({
      id: item.id,
      triangles: item.mesh.indices.length / 3,
      views: viewMetrics(multiView([item])),
    })),
  };
}
