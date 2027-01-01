import { decodeGlb, encodeGlb } from "../../../bench/procedural-3d/src/gltf.ts";
import { type Mesh } from "../../../bench/procedural-3d/src/mesh.ts";
import {
  add,
  bounds3,
  cross,
  sub,
  unit,
  type Vec2,
  type Vec3,
} from "../../../bench/procedural-3d/src/vector.ts";
import { makeScene, sceneMaterial, type Controls, type ObjectSpec } from "./scene.ts";

const yUp = ([x, y, z]: Vec3): Vec3 => [x, z, -y];
const zUp = ([x, y, z]: Vec3): Vec3 => [x, -z, y];
const textureCorners: readonly [Vec2, Vec2, Vec2] = [
  [0, 0],
  [0.5, 0],
  [0, 0.5],
];
const equal = (a: readonly number[], b: readonly number[]) =>
  a.length === b.length && a.every((value, i) => Math.abs(value - (b[i] ?? NaN)) <= 1e-5);

function triangles(object: ObjectSpec): Vec3[][] {
  return object.faces.flatMap((face) =>
    face.slice(1, -1).map((vertex, i) => {
      const points = [face[0], vertex, face[i + 2]].map((index) =>
        index === undefined ? undefined : object.vertices[index],
      );
      if (!points.every((point) => point !== undefined)) throw new Error("invalid_scene_face");
      return points;
    }),
  );
}

function mesh(object: ObjectSpec): Mesh {
  const positions: Vec3[] = [];
  const normals: Vec3[] = [];
  const uv: Vec2[] = [];
  for (const triangle of triangles(object)) {
    const [a, b, c] = triangle;
    if (!a || !b || !c) throw new Error("invalid_scene_triangle");
    const normal = yUp(unit(cross(sub(b, a), sub(c, a))));
    positions.push(yUp(a), yUp(b), yUp(c));
    normals.push(normal, normal, normal);
    uv.push(...textureCorners);
  }
  return { positions, normals, uv, indices: positions.map((_, i) => i) };
}

/** Export only the closed canonical scene. No native project scripts or external assets enter GLB. */
export function sceneGlb(controls: Controls) {
  const scene = makeScene(controls);
  const cached = new Map<ObjectSpec["vertices"], Mesh>();
  const artifact = encodeGlb(
    scene.objects.map((object) => {
      let geometry = cached.get(object.vertices);
      if (geometry === undefined) {
        geometry = mesh(object);
        cached.set(object.vertices, geometry);
      }
      return {
        id: object.id,
        mesh: geometry,
        offset: yUp(object.position),
        material: sceneMaterial(object.material),
      };
    }),
    true,
  );
  return {
    ...artifact,
    sceneDigest: scene.digest,
    losses: [...artifact.losses, "faces_triangulated", "placeholder_uvs"],
    evidence: { nativeSceneExecuted: null, interchange: "encoded" as const },
  };
}

/** Inspect decoded geometry and paint against the canonical Z-up scene. */
export function verifySceneGlb(controls: Controls, bytes: Uint8Array) {
  const scene = makeScene(controls);
  const decoded = decodeGlb(bytes);
  const byId = new Map(decoded.instances.map((instance) => [instance.id, instance]));
  const issues = new Set<string>();
  if (scene.objects.length !== decoded.instances.length) issues.add("object_identity");
  const world: Vec3[] = [];
  let triangleCount = 0;
  for (const object of scene.objects) {
    const part = byId.get(object.id);
    if (!part) {
      issues.add("object_identity");
      continue;
    }
    const offset = zUp(part.offset);
    if (!equal(offset, object.position)) issues.add("applied_transform");
    const stored = part.mesh.indices.map((index) => {
      const local = part.mesh.positions[index];
      if (!local) throw new Error("invalid_scene_position");
      return add(zUp(local), offset);
    });
    const expected = triangles(object)
      .flat()
      .map((local) => add(local, object.position));
    if (stored.length !== expected.length) issues.add("triangle_count");
    else if (stored.some((point, index) => !equal(point, expected[index] ?? [])))
      issues.add("triangle_geometry");
    const paint = sceneMaterial(object.material);
    if (
      !equal(paint.rgba, part.material.rgba) ||
      paint.roughness !== part.material.roughness ||
      paint.metallic !== part.material.metallic
    )
      issues.add("material_role");
    triangleCount += stored.length / 3;
    world.push(...stored);
  }
  const bounds = world.length > 0 ? bounds3(world) : null;
  if (
    !bounds ||
    !equal(bounds.lo, scene.expectedBounds.minimum) ||
    !equal(bounds.hi, scene.expectedBounds.maximum)
  )
    issues.add("world_bounds");
  return {
    status: issues.size === 0 ? ("matches" as const) : ("differs" as const),
    failures: [...issues],
    artifact: decoded.digest,
    scene: scene.digest,
    ids: decoded.instances.map(({ id }) => id),
    triangleCount,
    bounds,
    nativeSceneExecuted: null,
  };
}
