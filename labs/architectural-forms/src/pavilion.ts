import { structuredDigest } from "../../../packages/contracts/src/index.ts";
import {
  box,
  sweep,
  matte,
  type Instance,
  type Mesh,
  type Material,
} from "../../../bench/procedural-3d/src/mesh.ts";
import { encodeGlb } from "../../../bench/procedural-3d/src/gltf.ts";
import { add, bounds3, type Vec2, type Vec3 } from "../../../bench/procedural-3d/src/vector.ts";
import { multiView } from "../../concept-scenes/src/proof.ts";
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
}
const proper = (n: number, min: number, max: number) => Number.isFinite(n) && min <= n && n <= max;
export function pavilion(control: Pavilion) {
  if (
    (control.version as unknown) !== 1 ||
    (control.claim as unknown) !== "fictional-art-study" ||
    !Object.hasOwn(PROFILES, control.profile) ||
    !Number.isInteger(control.bays) ||
    control.bays < 2 ||
    control.bays > 5 ||
    !proper(control.openness, 0, 1) ||
    !proper(control.light, 0, 1) ||
    !proper(control.wind, -1, 1)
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
        const w = (bay - post * 2) * 0.43,
          h = system === "pointed-arch" ? w * 1.22 : w;
        const path = Array.from({ length: 25 }, (_, j): Vec2 => {
          const t = (j / 24) * Math.PI,
            y = Math.sin(t);
          return [
            w * Math.cos(t),
            height - h - 0.09 + (system === "pointed-arch" ? 1.22 : 1) * h * y,
          ];
        });
        // The two arcs meet with a deliberate change in slope at the crown.
        const profile =
          system === "pointed-arch"
            ? path.map(([px, py], j): Vec2 => [
                px,
                py - Math.abs(j - 12) * 0.004 + (j === 12 ? 0.035 : 0),
              ])
            : path;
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
    solid(`post-${side}-end`, [0.17, height, 0.17], [x, height / 2, 3.6]);
    solid(`canopy-${side}`, [0.77, 0.12, 7.5], [x, height + 0.24, 0]);
  }
  const projections = objects.map(({ id, mesh, offset }) => ({
    id,
    bounds: bounds3(mesh.positions.map((p) => add(p, offset))),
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
    target: [(i - 8) * 0.09, 1.6, -2.5 + i * 0.4] as Vec3,
    near: 0.1,
    far: 24,
  }));
  const cutGeometry = objects.flatMap(({ id, mesh, offset }) => {
    const segments: [Vec2, Vec2][] = [];
    for (let at = 0; at < mesh.indices.length; at += 3) {
      const corners = mesh.indices.slice(at, at + 3).flatMap((key) => {
        const local = mesh.positions[key];
        return local === undefined ? [] : [add(local, offset)];
      });
      const crossings: Vec2[] = [];
      for (const [index, p] of corners.entries()) {
        const next = corners[(index + 1) % 3];
        if (next === undefined) continue;
        if (Math.abs(p[2]) < 1e-10) crossings.push([p[0], p[1]]);
        if ((p[2] < -1e-10 && next[2] > 1e-10) || (p[2] > 1e-10 && next[2] < -1e-10)) {
          const t = p[2] / (p[2] - next[2]);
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
    path,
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
