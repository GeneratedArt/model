import { isPlainObject, structuredDigest } from "../../../packages/contracts/src/index.ts";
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
import { add, bounds3, rotateY, sub, type Vec3 } from "../../../bench/procedural-3d/src/vector.ts";

type Form = "box" | "fin" | "vessel" | "ribbon" | "terrain" | "frame";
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
  readonly border?: number;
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
const isArray = (value: unknown): boolean => Array.isArray(value);
const closed = (value: unknown, required: string, optional: readonly string[] = []) => {
  const keys = required.split(" ");
  return (
    isPlainObject(value) &&
    keys.every((key) => Object.hasOwn(value, key)) &&
    Object.keys(value).every((key) => keys.includes(key) || optional.includes(key))
  );
};
function corners(position: Vec3, size: Vec3, yaw = 0) {
  return [-0.5, 0.5].flatMap((x) =>
    [-0.5, 0.5].flatMap((y) =>
      [-0.5, 0.5].map((z) => add(position, rotateY([x * size[0], y * size[1], z * size[2]], yaw))),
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
    !closed(scene, "version approvedBrief units nodes materials relations clear") ||
    !isArray(scene.nodes) ||
    !isArray(scene.relations) ||
    !isArray(scene.clear) ||
    !isPlainObject(scene.materials) ||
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
      !closed(node, "id role parent position yaw size form material locked source", ["border"]) ||
      !isArray(node.position) ||
      !isArray(node.size) ||
      !identifier.test(node.id) ||
      !identifier.test(node.role) ||
      nodes.has(node.id) ||
      !tuple(node.size, 0.03, 20) ||
      !tuple(node.position, -50, 50) ||
      !validate(node.yaw, -Math.PI * 2, Math.PI * 2) ||
      !(["box", "fin", "vessel", "ribbon", "terrain", "frame"] as readonly string[]).includes(
        node.form,
      ) ||
      (node.source as unknown) !== "procedural" ||
      typeof node.locked !== "boolean" ||
      !Object.hasOwn(scene.materials, node.material) ||
      (node.form === "frame"
        ? node.border === undefined || !validate(node.border, 0.02, Math.min(...node.size) / 4)
        : node.border !== undefined)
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
      parent === null ? node.position : add(parent.position, rotateY(node.position, parent.yaw));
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
    if (!closed(relation, "kind subject object margin basis"))
      throw new Error("invalid_scene_relation");
    const a = world.get(relation.subject),
      b = world.get(relation.object),
      an = nodes.get(relation.subject),
      bn = nodes.get(relation.object);
    if (
      !a ||
      !b ||
      !an ||
      !bn ||
      a === b ||
      !validate(relation.margin, 0, 20) ||
      !(["world", "object-local", "front-view"] as readonly string[]).includes(relation.basis)
    )
      throw new Error("invalid_scene_relation");
    const { margin } = relation;
    const subjectCorners = corners(a.position, an.size, a.yaw);
    const objectCorners = corners(b.position, bn.size, b.yaw);
    const inBasis = (p: Vec3) =>
      relation.basis === "object-local" ? rotateY(sub(p, b.position), -b.yaw) : p;
    const aBounds = bounds3(subjectCorners.map(inBasis));
    const bBounds = bounds3(objectCorners.map(inBasis));
    let holds: boolean;
    switch (relation.kind) {
      case "inside":
        holds = inside(aBounds, bBounds, margin);
        break;
      case "clear-of":
        holds = !intersects(aBounds, bBounds, margin);
        break;
      case "supported-by":
        holds =
          Math.abs(aBounds.lo[1] - bBounds.hi[1]) <= margin + 1e-8 &&
          ([0, 2] as const).every(
            (i) => aBounds.lo[i] >= bBounds.lo[i] - 1e-8 && aBounds.hi[i] <= bBounds.hi[i] + 1e-8,
          );
        break;
      case "aligned": {
        const [ax, , az] = inBasis(a.position);
        const [bx, , bz] = inBasis(b.position);
        holds = Math.abs(ax - bx) <= margin && Math.abs(az - bz) <= margin;
        break;
      }
      case "left-of":
        holds = aBounds.hi[0] + margin <= bBounds.lo[0] + 1e-8;
        break;
      default:
        throw new Error("unknown_scene_relation");
    }
    if (!holds) violations.push(`${relation.kind}/${relation.subject}/${relation.object}`);
  }
  const clearIds = new Set<string>();
  for (const area of scene.clear) {
    if (
      !closed(area, "id center size") ||
      !isArray(area.center) ||
      !isArray(area.size) ||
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

const arrangements = {
  "around an empty chamber": { layout: "orbit" },
  "in a row": { layout: "row" },
  "inside an open frame": { layout: "frame" },
  "stacked on a pedestal": { layout: "stack" },
  "to the viewer's left of a pedestal": { layout: "left", basis: "front-view" },
  "to the object's left of a pedestal": { layout: "left", basis: "object-local" },
} as const;

export function spatialWords(text: string) {
  if (!text.isWellFormed() || text.length > 256) throw new Error("scene_text_budget");
  const match =
    /^(one|two|three|four|five|six|[1-9]|1[0-2]) (translucent |opaque )?(fin|fins|block|blocks|vessel|vessels|ribbon|ribbons) (.+)$/u.exec(
      text.toLowerCase().trim().replace(/[.!]$/u, "").replaceAll("’", "'"),
    );
  const words: Readonly<Record<string, number>> = {
    one: 1,
    two: 2,
    three: 3,
    four: 4,
    five: 5,
    six: 6,
  };
  const [, n = "", opacity, word = "", phrase = ""] = match ?? [];
  const count = words[n] ?? Number(n);
  const known = Object.hasOwn(arrangements, phrase)
    ? arrangements[phrase as keyof typeof arrangements]
    : undefined;
  if (!known || (count === 1) === word.endsWith("s"))
    return {
      status: "unresolved" as const,
      questions: ["review-object-count", "review-spatial-relation", "review-dimensions"],
    };
  const form = word.startsWith("fin")
    ? "fin"
    : word.startsWith("vessel")
      ? "vessel"
      : word.startsWith("ribbon")
        ? "ribbon"
        : "box";
  return {
    status: "needs-scale-review" as const,
    count,
    form,
    translucent: opacity === "translucent ",
    arrangement: known.layout,
    ...("basis" in known ? { basis: known.basis } : {}),
  } as const;
}

interface ReviewedScale {
  readonly size: Vec3;
  readonly spacing: number;
  readonly clearance: number;
  readonly anchorSize?: Vec3;
  readonly anchorYaw?: number;
}

export function sceneFromBrief(
  approved: ApprovedBrief,
  description: ReturnType<typeof spatialWords>,
  scale: ReviewedScale,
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
  if (
    !Number.isSafeInteger(description.count) ||
    description.count < 1 ||
    description.count > 12 ||
    !["fin", "vessel", "box", "ribbon"].includes(description.form) ||
    !["orbit", "row", "frame", "stack", "left"].includes(description.arrangement) ||
    typeof description.translucent !== "boolean" ||
    (description.arrangement === "left" &&
      description.basis !== "front-view" &&
      description.basis !== "object-local")
  )
    throw new Error("invalid_scene_description");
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
  const chosen =
    typeof allowed === "string" && Object.hasOwn(available, allowed)
      ? available[allowed]
      : undefined;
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
  const layout = description.arrangement;
  const orbit = layout === "orbit",
    framed = layout === "frame";
  const needsAnchor = framed || layout === "stack" || layout === "left";
  const anchorYaw = scale.anchorYaw ?? 0;
  if (
    needsAnchor &&
    (!scale.anchorSize ||
      !tuple(scale.anchorSize, 0.03, 12) ||
      !validate(anchorYaw, -Math.PI * 2, Math.PI * 2))
  )
    throw new Error("unreviewed_anchor_scale");
  const anchorId = framed ? "open-frame" : "pedestal";
  const [ax, ay, az] = scale.anchorSize ?? [1, 1, 1];
  const anchor: ObjectNode = {
    id: anchorId,
    role: anchorId,
    parent: null,
    position: [0, ay / 2, 0],
    yaw: anchorYaw,
    size: [ax, ay, az],
    form: framed ? "frame" : "box",
    material: "anchor",
    source: "procedural",
    locked: true,
    ...(framed ? { border: scale.clearance } : {}),
  };
  const objects = Array.from({ length: description.count }, (_, i): ObjectNode => {
    const angle = (i * 2 * Math.PI) / description.count;
    const row = (i - (description.count - 1) / 2) * scale.spacing;
    let position: Vec3 = [row, scale.size[1] / 2, 0];
    if (orbit)
      position = [
        Math.cos(angle) * scale.spacing,
        scale.size[1] / 2,
        Math.sin(angle) * scale.spacing,
      ];
    if (framed) position = [row, 0, 0];
    if (layout === "stack") position = [0, ay / 2 + scale.size[1] * (i + 0.5), 0];
    if (layout === "left") {
      const explicitWorld = description.basis === "front-view";
      const anchorHalfSpan = explicitWorld
        ? (Math.abs(Math.cos(anchorYaw)) * ax + Math.abs(Math.sin(anchorYaw)) * az) / 2
        : ax / 2;
      const offset: Vec3 = [
        -anchorHalfSpan -
          scale.clearance -
          scale.size[0] / 2 -
          (description.count - 1 - i) * scale.spacing,
        scale.size[1] / 2,
        0,
      ];
      position = explicitWorld ? offset : rotateY(offset, anchorYaw);
    }
    return {
      id: `${description.form}-${i + 1}`,
      role: description.form,
      parent: framed || layout === "stack" ? anchorId : null,
      position,
      yaw: orbit
        ? angle
        : layout === "left" && description.basis === "object-local"
          ? anchorYaw
          : 0,
      size: scale.size,
      form: description.form,
      material: "surface",
      locked: false,
      source: "procedural",
    };
  });
  const relations: Relation[] = [];
  if (framed || layout === "left")
    for (const object of objects) {
      relations.push({
        kind: framed ? "inside" : "left-of",
        subject: object.id,
        object: anchorId,
        margin: scale.clearance,
        basis: framed ? "object-local" : (description.basis ?? "front-view"),
      });
    }
  if (layout === "stack")
    for (const [index, object] of objects.entries()) {
      const below = objects[index - 1]?.id ?? anchorId;
      relations.push(
        {
          kind: "supported-by",
          subject: object.id,
          object: below,
          margin: 0,
          basis: "object-local",
        },
        { kind: "aligned", subject: object.id, object: below, margin: 1e-8, basis: "object-local" },
      );
    }
  else {
    for (const [index, a] of objects.entries())
      for (const b of objects.slice(index + 1))
        relations.push({
          kind: "clear-of",
          subject: a.id,
          object: b.id,
          margin: 0,
          basis: "world",
        });
  }
  const scene: SemanticScene = {
    version: 1,
    approvedBrief: confirm.approvedDigest,
    units: "metres",
    nodes: needsAnchor ? [anchor, ...objects] : objects,
    materials: {
      surface: { ...matte, rgba: [tint[0], tint[1], tint[2], alpha] },
      ...(needsAnchor ? { anchor: { ...matte, rgba: [0.26, 0.22, 0.17, 1] } as const } : {}),
    },
    relations,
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
  if (node.form === "frame" && node.border !== undefined) {
    const width = node.border;
    const parts: { size: Vec3; at: Vec3 }[] = [
      { size: [width, y, z], at: [-(x - width) / 2, 0, 0] },
      { size: [width, y, z], at: [(x - width) / 2, 0, 0] },
      { size: [x - 2 * width, width, z], at: [0, -(y - width) / 2, 0] },
      { size: [x - 2 * width, width, z], at: [0, (y - width) / 2, 0] },
    ];
    const positions: Vec3[] = [],
      normals: Vec3[] = [],
      uv: Mesh["uv"][number][] = [],
      indices: number[] = [];
    for (const part of parts) {
      const segment = box(part.size),
        offset = positions.length;
      positions.push(...segment.positions.map((p) => add(part.at, p)));
      normals.push(...segment.normals);
      // A subdivided atlas assigns each beam its own UV quarter.
      const band = parts.indexOf(part) / 4;
      uv.push(...segment.uv.map(([u, v]) => [band + u / 4, v] as const));
      indices.push(...segment.indices.map((i) => i + offset));
    }
    return { positions, normals, uv, indices };
  }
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
    const key = JSON.stringify([node.form, node.size, node.border]);
    let mesh = meshes.get(key);
    if (!mesh) {
      mesh = localMesh(node);
      meshes.set(key, mesh);
    }
    return {
      id: node.id,
      mesh,
      offset: pose.position,
      yaw: Math.atan2(Math.sin(pose.yaw), Math.cos(pose.yaw)),
      material,
    };
  });
  const glb = encodeGlb(instances, true);
  const losses = scene.nodes.some((node) => node.parent !== null)
    ? [...glb.losses, "parent_hierarchy_flattened_to_world_poses"]
    : glb.losses;
  return {
    status: "assembled" as const,
    layout: preview.digest,
    instances,
    glb: { ...glb, losses },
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
