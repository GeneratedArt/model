import { structuredDigest } from "../../../packages/contracts/src/index.ts";
import {
  box,
  foldedPanel,
  sweep,
  matte,
  type Instance,
  type Mesh,
  type Material,
} from "../../../bench/procedural-3d/src/mesh.ts";
import { encodeGlb } from "../../../bench/procedural-3d/src/gltf.ts";
import {
  bounds3,
  placePoint,
  type Vec2,
  type Vec3,
} from "../../../bench/procedural-3d/src/vector.ts";
import { multiView } from "../../concept-scenes/src/proof.ts";
import { wovenTexture } from "../../../bench/procedural-3d/src/texture.ts";
import { PROFILES, type ProfileId } from "./profiles.ts";

const footprint = { width: 8, depth: 8, clearWidth: 2.4 } as const;
const frame: Material = { ...matte, rgba: [0.39, 0.27, 0.15, 1] };
const ground: Material = { ...matte, rgba: [0.16, 0.19, 0.21, 1] };
export interface Pavilion {
  readonly version: 1;
  readonly profile: ProfileId;
  readonly bays: number;
  readonly openness: number;
  readonly light: number;
  readonly wind: number;
  readonly claim: "fictional-art-study";
  readonly ornament?: number;
  readonly curvature?: number;
  readonly cutAt?: number;
}
const proper = (n: number, min: number, max: number) => Number.isFinite(n) && min <= n && n <= max;
/** Two circular centres with common springline. Set centre spacing to zero for a round arch. */
export function archCenterline(
  halfSpan: number,
  springHeight: number,
  centerOffset: number,
): Vec2[] {
  if (
    !proper(halfSpan, 0.08, 4) ||
    !proper(springHeight, 0.1, 8) ||
    !proper(centerOffset, 0, halfSpan)
  )
    throw new Error("invalid_arch_profile");
  const radius = halfSpan + centerOffset;
  const limit = Math.acos(centerOffset / radius);
  const right = Array.from({ length: 13 }, (_, i): Vec2 => [
    i === 12 ? 0 : radius * Math.cos((limit * i) / 12) - centerOffset,
    springHeight + radius * Math.sin((limit * i) / 12),
  ]);
  return [
    ...right,
    ...right
      .slice(0, -1)
      .reverse()
      .map(([x, y]): Vec2 => [-x, y]),
  ];
}

export function pavilion(control: Pavilion) {
  const { ornament = 0, curvature = 0.5, cutAt = 0 } = control;
  if (
    (control.version as unknown) !== 1 ||
    (control.claim as unknown) !== "fictional-art-study" ||
    !Object.hasOwn(PROFILES, control.profile) ||
    !Number.isInteger(control.bays) ||
    control.bays < 2 ||
    control.bays > 5 ||
    !proper(control.openness, 0, 1) ||
    !proper(control.light, 0, 1) ||
    !proper(control.wind, -1, 1) ||
    !proper(ornament, 0, 1) ||
    !proper(curvature, 0, 1) ||
    !proper(cutAt, -3.2, 3.2)
  )
    throw new Error("invalid_pavilion_controls");
  const description = PROFILES[control.profile];
  const modules = control.bays,
    bay = 7.2 / modules;
  const objects: Instance[] = [];
  const solid = (id: string, size: Vec3, offset: Vec3, m = frame) =>
    objects.push({ id, mesh: box(size), offset, material: m });
  solid("floor", [8, 0.12, 8], [0, -0.06, 0], ground);
  const height = Math.min(3.35, bay * description.ratio);
  const open: number[] = [];
  const sidePositions = [-3.45, 3.45];
  const system = description.system;
  const screenPaint: Material = {
    ...frame,
    rgba: [0.74, 0.55, 0.4, 1],
    roughness: 0.79,
    baseTexture: wovenTexture({
      size: 32,
      repeats: 4,
      ground: [0.14, 0.06, 0.025],
      thread: [0.72, 0.54, 0.25],
    }),
  };
  const toSide = (mesh: Mesh): Mesh => {
    const transform = ([x, y, z]: Vec3): Vec3 => [z, y, -x];
    return {
      ...mesh,
      positions: mesh.positions.map(transform),
      normals: mesh.normals.map(transform),
    };
  };
  for (const [side, x] of sidePositions.entries()) {
    for (let i = 0; i < modules; i++) {
      const origin = -3.6 + i * bay;
      const z = origin + bay * 0.5;
      const shift = control.wind * 0.09 * Math.sin(i + side);
      const screen = proper(control.openness + shift, 0, 1)
        ? control.openness + shift
        : control.openness;
      const radial = system === "round-arch" || system === "pointed-arch";
      const post = system === "mass" ? 0.42 : system === "trabeated" ? 0.23 : 0.14;
      solid(`post-${side}-${i}`, [post, height, post], [x, height / 2, origin]);
      if (radial) {
        const w = (bay - post * 2) * 0.43;
        const center = system === "pointed-arch" ? w * (0.33 + 0.42 * curvature) : 0;
        const rise = Math.sqrt((w + center) ** 2 - center ** 2);
        const profile = archCenterline(w, height - rise - 0.09, center);
        objects.push({
          id: `arch-${side}-${i}`,
          mesh: toSide(sweep(profile, 0.065, 8)),
          offset: [x, 0, z],
          material: frame,
        });
        open.push(bay - post * 2);
      } else if (system === "screen" || system === "frame") {
        const slots = system === "screen" ? 5 : 3;
        const openness = Math.min(0.94, Math.max(0.12, screen * 0.72 + control.light * 0.2));
        for (let segment = 0; segment < slots; segment++) {
          const length = (bay - post * 2) / slots;
          solid(
            `screen-${side}-${i}-${segment}`,
            [0.07, height * 0.81, length * (1 - openness)],
            [x, height * 0.43, origin + post + (segment + 0.5) * length],
          );
        }
        open.push((bay - post * 2) * openness);
      } else if (system === "rib-canopy") {
        const span = (bay - 2 * post) * 0.43;
        const route = Array.from({ length: 21 }, (_, j): Vec2 => {
          const t = (Math.PI * j) / 20;
          return [
            span * Math.cos(t),
            height * 0.52 +
              height * 0.36 * Math.sin(t) +
              curvature * 0.19 * Math.sin(t * 3 + i * 0.2),
          ];
        });
        objects.push({
          id: `rib-${side}-${i}`,
          mesh: toSide(sweep(route, 0.062, 10)),
          offset: [x, 0, z],
          material: frame,
        });
        open.push(bay - 2 * post);
      } else if (system === "folded-screen" || system === "segmented-screen") {
        const panels = system === "folded-screen" ? 2 : 3;
        const segment = (bay - 2 * post) / panels;
        const gap = 0.15 + 0.45 * screen;
        for (let j = 0; j < panels; j++) {
          const span = segment * (1 - gap);
          const amplitude =
            0.035 + (curvature * 0.19 + ornament * 0.1) * (0.55 + 0.45 * control.light);
          const phase = (((i + j) % 4) * Math.PI) / 3 + shift;
          objects.push({
            id: `fold-${side}-${i}-${j}`,
            mesh: toSide(foldedPanel(span, height * (0.58 + 0.08 * j), amplitude, 2 + j, phase)),
            yaw: side === 0 ? 0 : Math.PI,
            material: screenPaint,
            offset: [x, height * 0.5, origin + post + (j + 0.5) * segment],
          });
        }
        open.push((bay - 2 * post) * gap);
      } else if (system === "mass") {
        solid(
          `mass-${side}-${i}`,
          [0.65, height * 0.64, bay * 0.47],
          [x, height * 0.32, z + bay * 0.2],
        );
        open.push(bay * 0.53);
      } else {
        solid(`lintel-${side}-${i}`, [0.23, 0.16, bay], [x, height + 0.08, z]);
        if (system === "axis")
          solid(
            `inset-${side}-${i}`,
            [0.3 + i * 0.03, 0.65, bay * 0.23],
            [x - side * 0.08, 0.34, z + 0.15 * bay],
          );
        open.push(bay - post * 2);
      }
    }
    if (ornament > 0)
      for (let i = 0; i < modules * 3; i++) {
        const z = -3.6 + (i + 0.5) * (7.2 / (modules * 3));
        solid(
          `ornament-${side}-${i}`,
          [0.12 + ornament * 0.11, 0.03 + ornament * 0.09, 0.14],
          [x - 0.28 + side * 0.56, height + 0.14, z],
        );
      }
    solid(`post-${side}-end`, [0.17, height, 0.17], [x, height / 2, 3.6]);
    solid(`canopy-${side}`, [0.77, 0.12, 7.5], [x, height + 0.24, 0]);
  }
  const projections = objects.map(({ id, mesh, offset, yaw }) => ({
    id,
    bounds: bounds3(mesh.positions.map((p) => placePoint(p, offset, yaw))),
  }));
  if (
    projections.some(
      ({ id, bounds }) =>
        id !== "floor" &&
        bounds.lo[0] < footprint.clearWidth / 2 &&
        bounds.hi[0] > -footprint.clearWidth / 2,
    )
  )
    throw new Error("blocked_circulation");
  const path = Array.from({ length: 17 }, (_, i) => ({
    frame: i * 4,
    eye: [0, 1.5, -3.6 + i * 0.45] as Vec3,
    target: [1.55 * Math.sin(((i - 2) * Math.PI) / 18), 1.42, -2.5 + i * 0.4] as Vec3,
    near: 0.1,
    far: 24,
  }));
  const cutGeometry = objects.flatMap(({ id, mesh, offset, yaw }) => {
    const segments: [Vec2, Vec2][] = [];
    for (let at = 0; at < mesh.indices.length; at += 3) {
      const corners = mesh.indices.slice(at, at + 3).flatMap((key) => {
        const local = mesh.positions[key];
        return local === undefined ? [] : [placePoint(local, offset, yaw)];
      });
      const crossings: Vec2[] = [];
      const distances = corners.map((p) => p[2] - cutAt);
      if (distances.every((d) => Math.abs(d) < 1e-10)) continue;
      for (const [index, p] of corners.entries()) {
        const j = (index + 1) % 3,
          next = corners[j],
          a = distances[index],
          b = distances[j];
        if (next === undefined || a === undefined || b === undefined) continue;
        if (Math.abs(a) < 1e-10) crossings.push([p[0], p[1]]);
        if ((a < -1e-10 && b > 1e-10) || (a > 1e-10 && b < -1e-10)) {
          const t = a / (a - b);
          crossings.push([p[0] + t * (next[0] - p[0]), p[1] + t * (next[1] - p[1])]);
        }
      }
      const [a, b] = crossings;
      if (
        crossings.length === 2 &&
        a !== undefined &&
        b !== undefined &&
        Math.hypot(a[0] - b[0], a[1] - b[1]) > 1e-8
      )
        segments.push([a, b]);
    }
    return segments.length > 0 ? [{ id, segments }] : [];
  });
  const cut = cutGeometry.map(({ id }) => id);
  const plan = projections.map(({ id, bounds }) => ({
    id,
    span: [bounds.lo[0], bounds.lo[2], bounds.hi[0], bounds.hi[2]],
  }));
  return {
    version: 1 as const,
    control,
    objects,
    openings: open,
    footprint,
    plan,
    cut,
    cutGeometry,
    cutAt,
    path,
    elevation: projections.map(({ id, bounds }) => ({
      id,
      outline: [bounds.lo[2], bounds.lo[1], bounds.hi[2], bounds.hi[1]],
    })),
    views: multiView(objects),
    glb: encodeGlb(objects, true),
    description,
    diffuseLight: { direction: [1, 0.8, -0.5] as Vec3, intensity: control.light },
    room: { id: "central-court", x: 0, z: 0, width: footprint.clearWidth, depth: 7.2 },
    expressiveCues: open.map((width, i) => ({ frame: i * 8, gain: width / bay })),
    studyDigest: structuredDigest("architectural-forms/v1/pavilion", control),
    sourceEvidence: "issue-cited-profile-review-pending" as const,
    scope: "fictional-art-study" as const,
  };
}
