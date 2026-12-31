import { structuredDigest } from "../../../packages/contracts/src/index.ts";
import {
  requireApproved,
  semanticControls,
  type ApprovedBrief,
} from "../../../native/contracts/src/artist-brief/brief.ts";
import {
  box,
  checkMaterial,
  lathe,
  sweep,
  surface,
  matte,
  type Instance,
  type Material,
  type Mesh,
} from "../../../bench/procedural-3d/src/mesh.ts";
import { fromHex } from "../../../bench/three/src/color.ts";
import { encodeGlb } from "../../../bench/procedural-3d/src/gltf.ts";
import { add, bounds3, dot, sub, type Vec3 } from "../../../bench/procedural-3d/src/vector.ts";

type Form = "box" | "fin" | "vessel" | "ribbon" | "terrain";
export interface ObjectNode {
  readonly id: string;
  readonly role: string;
  readonly parent: string | null;
  readonly position: Vec3;
  readonly yaw: number;
  readonly size: Vec3;
  readonly form: Form;
  readonly material: string;
  readonly locked: boolean;
  readonly source: "procedural";
}
interface Relation {
  readonly kind: "left-of" | "inside" | "clear-of" | "supported-by" | "aligned";
  readonly subject: string;
  readonly object: string;
  readonly margin: number;
  readonly basis: "world" | "object-local" | "front-view";
}
export interface SemanticScene {
  readonly version: 1;
  readonly approvedBrief: string;
  readonly units: "metres";
  readonly nodes: readonly ObjectNode[];
  readonly materials: Readonly<Record<string, Material>>;
  readonly relations: readonly Relation[];
  readonly clear: readonly { readonly id: string; readonly center: Vec3; readonly size: Vec3 }[];
}

const identifier = /^[a-z][a-z0-9-]{0,47}$/u;
const validate = (v: number, lo: number, hi: number) => Number.isFinite(v) && lo <= v && v <= hi;
const tuple = (v: Vec3, lo: number, hi: number) =>
  (v.length as number) === 3 && v.every((x) => validate(x, lo, hi));
const rotate = (p: Vec3, yaw: number): Vec3 => [
  p[0] * Math.cos(yaw) + p[2] * Math.sin(yaw),
  p[1],
  p[2] * Math.cos(yaw) - p[0] * Math.sin(yaw),
];
function corners(position: Vec3, size: Vec3, yaw = 0) {
  return [-0.5, 0.5].flatMap((x) =>
    [-0.5, 0.5].flatMap((y) =>
      [-0.5, 0.5].map((z) => add(position, rotate([x * size[0], y * size[1], z * size[2]], yaw))),
    ),
  );
}
type Bounds = ReturnType<typeof bounds3>;
const axes = [0, 1, 2] as const;
const intersects = (a: Bounds, b: Bounds, margin: number) =>
  axes.every((i) => a.lo[i] < b.hi[i] + margin && b.lo[i] < a.hi[i] + margin);
const inside = (a: Bounds, b: Bounds, margin: number) =>
  axes.every((i) => a.lo[i] >= b.lo[i] + margin && a.hi[i] <= b.hi[i] - margin);

export function inspectScene(scene: SemanticScene) {
  if (
    (scene.version as unknown) !== 1 ||
    (scene.units as unknown) !== "metres" ||
    !/^sha256:[a-f0-9]{64}$/u.test(scene.approvedBrief) ||
    scene.nodes.length < 1 ||
    scene.nodes.length > 80 ||
    scene.relations.length > 128 ||
    scene.clear.length > 16 ||
    Object.keys(scene.materials).length > 32
  )
    throw new Error("invalid_scene_contract");
  for (const [id, m] of Object.entries(scene.materials)) {
    if (!identifier.test(id)) throw new Error("invalid_material_slot");
    checkMaterial(m);
  }
  const nodes = new Map<string, ObjectNode>();
  for (const node of scene.nodes) {
    if (
      !identifier.test(node.id) ||
      !identifier.test(node.role) ||
      nodes.has(node.id) ||
      !tuple(node.size, 0.03, 20) ||
      !tuple(node.position, -50, 50) ||
      !validate(node.yaw, -Math.PI * 2, Math.PI * 2) ||
      !(["box", "fin", "vessel", "ribbon", "terrain"] as readonly string[]).includes(node.form) ||
      (node.source as unknown) !== "procedural" ||
      typeof node.locked !== "boolean" ||
      !Object.hasOwn(scene.materials, node.material)
    )
      throw new Error("invalid_scene_node");
    nodes.set(node.id, node);
  }
  const world = new Map<string, { position: Vec3; yaw: number; bounds: Bounds }>();
  const working = new Set<string>();
  function visit(id: string): { position: Vec3; yaw: number; bounds: Bounds } {
    const existing = world.get(id);
    if (existing) return existing;
    const node = nodes.get(id);
    if (!node || working.has(id) || working.size > 16) throw new Error("invalid_scene_parent");
    working.add(id);
    const parent = node.parent === null ? null : visit(node.parent);
    const position =
      parent === null ? node.position : add(parent.position, rotate(node.position, parent.yaw));
    const yaw = node.yaw + (parent?.yaw ?? 0);
    if (!tuple(position, -100, 100)) throw new Error("scene_world_range");
    const result = { position, yaw, bounds: bounds3(corners(position, node.size, yaw)) };
    world.set(id, result);
    working.delete(id);
    return result;
  }
  for (const id of nodes.keys()) visit(id);
  const violations: string[] = [];
  for (const relation of scene.relations) {
    const a = world.get(relation.subject),
      b = world.get(relation.object),
      an = nodes.get(relation.subject);
    if (
      !a ||
      !b ||
      !an ||
      a === b ||
      !validate(relation.margin, 0, 20) ||
      !(["world", "object-local", "front-view"] as readonly string[]).includes(relation.basis)
    )
      throw new Error("invalid_scene_relation");
    const { margin } = relation;
    let holds: boolean;
    switch (relation.kind) {
      case "inside":
        holds = inside(a.bounds, b.bounds, margin);
        break;
      case "clear-of":
        holds = !intersects(a.bounds, b.bounds, margin);
        break;
      case "supported-by":
        holds =
          Math.abs(a.bounds.lo[1] - b.bounds.hi[1]) <= margin + 1e-8 &&
          [0, 2].every(
            (i) =>
              (a.bounds.lo[i] ?? Infinity) >= (b.bounds.lo[i] ?? 0) - 1e-8 &&
              (a.bounds.hi[i] ?? Infinity) <= (b.bounds.hi[i] ?? 0) + 1e-8,
          );
        break;
      case "aligned":
        holds =
          Math.abs(a.position[0] - b.position[0]) <= margin &&
          Math.abs(a.position[2] - b.position[2]) <= margin;
        break;
      case "left-of": {
        const axis =
          relation.basis === "object-local" ? rotate([1, 0, 0], b.yaw) : ([1, 0, 0] as const);
        const projection = corners(a.position, an.size, a.yaw).map((p) =>
          dot(sub(p, b.position), axis),
        );
        holds = Math.max(...projection) + margin <= 0;
        break;
      }
      default:
        throw new Error("unknown_scene_relation");
    }
    if (!holds) violations.push(`${relation.kind}/${relation.subject}/${relation.object}`);
  }
  const clearIds = new Set<string>();
  for (const area of scene.clear) {
    if (
      !identifier.test(area.id) ||
      clearIds.has(area.id) ||
      !tuple(area.size, 0.03, 20) ||
      !tuple(area.center, -100, 100)
    )
      throw new Error("invalid_negative_volume");
    clearIds.add(area.id);
    const space = bounds3(corners(area.center, area.size));
    for (const [node, { bounds }] of world)
      if (intersects(bounds, space, 0)) violations.push(`negative-space/${area.id}/${node}`);
  }
  return {
    version: 1 as const,
    digest: structuredDigest("concept-scenes/v1/world", scene),
    world,
    violations,
  };
}

export function spatialWords(text: string) {
  if (!text.isWellFormed() || text.length > 256) throw new Error("scene_text_budget");
  const match =
    /^(one|two|three|four|five|six|[1-9]|1[0-2]) (translucent |opaque )?(fin|fins|block|blocks|vessel|vessels) (around an empty chamber|in a row)$/u.exec(
      text.toLowerCase().trim().replace(/[.!]$/u, ""),
    );
  if (!match)
    return {
      status: "unresolved" as const,
      questions: ["review-object-count", "review-spatial-relation", "review-dimensions"],
    };
  const words: Readonly<Record<string, number>> = {
    one: 1,
    two: 2,
    three: 3,
    four: 4,
    five: 5,
    six: 6,
  };
  const [, n = "", opacity, word = "", arrangement] = match;
  return {
    status: "needs-scale-review" as const,
    count: words[n] ?? Number(n),
    form: word.startsWith("fin")
      ? ("fin" as const)
      : word.startsWith("vessel")
        ? ("vessel" as const)
        : ("box" as const),
    translucent: opacity === "translucent ",
    arrangement: arrangement === "around an empty chamber" ? ("orbit" as const) : ("row" as const),
  };
}

export function sceneFromBrief(
  approved: ApprovedBrief,
  description: ReturnType<typeof spatialWords>,
  scale: { readonly size: Vec3; readonly spacing: number; readonly clearance: number },
) {
  const confirm = requireApproved(approved);
  const controls = semanticControls(confirm.brief);
  if (
    description.status !== "needs-scale-review" ||
    controls.dimensions !== 3 ||
    !Array.isArray(controls.deliverables) ||
    !controls.deliverables.includes("scene3d")
  )
    throw new Error("unapproved_scene_interpretation");
  if (controls.subjectCount !== undefined && controls.subjectCount !== description.count)
    throw new Error("brief_count_conflict");
  if (controls.centreEmpty === true && description.arrangement !== "orbit")
    throw new Error("brief_centre_conflict");
  if (
    !tuple(scale.size, 0.03, 8) ||
    !validate(scale.spacing, 0.04, 8) ||
    !validate(scale.clearance, 0.04, 8)
  )
    throw new Error("unreviewed_scale");
  const available: Readonly<Record<string, number>> = {
    red: 0xbf382c,
    blue: 0x366da8,
    green: 0x4ca482,
    white: 0xe9ebe5,
    black: 0x1d242b,
    gold: 0xe4b55b,
    violet: 0x9f77c2,
    orange: 0xf29855,
  };
  const palette: readonly unknown[] = Array.isArray(controls.palette) ? controls.palette : [];
  const allowed = palette[0];
  const excluded = Array.isArray(controls.excludedColours) ? controls.excludedColours : [];
  const chosen = typeof allowed === "string" ? available[allowed] : undefined;
  if (
    (typeof allowed === "string" && chosen === undefined) ||
    excluded.includes(typeof allowed === "string" ? allowed : "green") ||
    (typeof controls.opacityPercent === "number" &&
      (controls.opacityPercent === 0 ||
        (description.translucent && controls.opacityPercent === 100) ||
        (!description.translucent && controls.opacityPercent < 100)))
  )
    throw new Error("unresolved_material_constraints");
  const tint: Vec3 =
    chosen === undefined ? [matte.rgba[0], matte.rgba[1], matte.rgba[2]] : fromHex(chosen);
  const alpha =
    typeof controls.opacityPercent === "number"
      ? controls.opacityPercent / 100
      : description.translucent
        ? 0.48
        : 1;
  const orbit = description.arrangement === "orbit";
  const objects = Array.from({ length: description.count }, (_, i): ObjectNode => {
    const angle = (i * 2 * Math.PI) / description.count;
    return {
      id: `${description.form}-${i + 1}`,
      role: description.form,
      parent: null,
      position: orbit
        ? [Math.cos(angle) * scale.spacing, scale.size[1] / 2, Math.sin(angle) * scale.spacing]
        : [(i - (description.count - 1) / 2) * scale.spacing, scale.size[1] / 2, 0],
      yaw: orbit ? angle : 0,
      size: scale.size,
      form: description.form,
      material: "surface",
      locked: false,
      source: "procedural",
    };
  });
  const scene: SemanticScene = {
    version: 1,
    approvedBrief: confirm.approvedDigest,
    units: "metres",
    nodes: objects,
    materials: {
      surface: { ...matte, rgba: [tint[0], tint[1], tint[2], alpha] },
    },
    relations: [],
    clear: orbit
      ? [
          {
            id: "chamber",
            center: [0, scale.size[1] / 2, 0],
            size: [scale.clearance, scale.size[1], scale.clearance],
          },
        ]
      : [],
  };
  return { scene, observations: inspectScene(scene) };
}

function localMesh(node: ObjectNode): Mesh {
  const [x, y, z] = node.size;
  if (node.form === "vessel") {
    const w = Math.min(x, z);
    return lathe(
      [
        [w * 0.23, -y / 2],
        [w * 0.45, -y * 0.25],
        [w * 0.43, y * 0.2],
        [w * 0.32, y / 2],
      ],
      24,
    );
  }
  if (node.form === "ribbon")
    return sweep(
      [
        [-x * 0.36, -y * 0.36],
        [0, -y * 0.1],
        [x * 0.36, y * 0.36],
      ],
      Math.max(0.01, Math.min(x, y, z) * 0.12),
      12,
    );
  if (node.form === "terrain") return surface(Math.min(x, z), y / 2, 20, 7);
  return box(node.size);
}

export function assemble(scene: SemanticScene) {
  const preview = inspectScene(scene);
  if (preview.violations.length > 0)
    return { status: "blocked" as const, violations: preview.violations };
  const meshes = new Map<string, Mesh>();
  const instances = scene.nodes.map((node): Instance => {
    const pose = preview.world.get(node.id),
      material = scene.materials[node.material];
    if (!pose || !material) throw new Error("missing_scene_geometry");
    const key = JSON.stringify([node.form, node.size, pose.yaw]);
    let mesh = meshes.get(key);
    if (!mesh) {
      const shape = localMesh(node);
      mesh = {
        ...shape,
        positions: shape.positions.map((p) => rotate(p, pose.yaw)),
        normals: shape.normals.map((p) => rotate(p, pose.yaw)),
      };
      meshes.set(key, mesh);
    }
    return { id: node.id, mesh, offset: pose.position, material };
  });
  return {
    status: "assembled" as const,
    layout: preview.digest,
    instances,
    glb: encodeGlb(instances, true),
    scope: "artistic-geometry" as const,
  };
}
export function moveObject(scene: SemanticScene, base: string, id: string, position: Vec3) {
  const preview = inspectScene(scene);
  const node = scene.nodes.find((item) => item.id === id);
  if (base !== preview.digest || !node || node.locked)
    throw new Error("stale_or_locked_scene_edit");
  const next = {
    ...scene,
    nodes: scene.nodes.map((item) => (item.id === id ? { ...item, position } : item)),
  };
  const result = inspectScene(next);
  for (const item of scene.nodes)
    if (
      item.locked &&
      JSON.stringify(preview.world.get(item.id)) !== JSON.stringify(result.world.get(item.id))
    )
      throw new Error("edit_moves_locked_descendant");
  if (result.violations.length > 0) throw new Error("edit_breaks_scene_constraint");
  return {
    scene: next,
    digest: result.digest,
    inverse: { base: result.digest, id, position: node.position },
  };
}
