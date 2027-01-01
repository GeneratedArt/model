import type { Instance } from "./mesh.ts";
import { bounds3, cross, dot, placePoint, sub, unit, type Vec3 } from "./vector.ts";

export interface Camera {
  readonly id: string;
  readonly eye: Vec3;
  readonly target: Vec3;
  readonly fov: number;
  readonly near: number;
  readonly far: number;
}
export interface LightRig {
  readonly version: 1;
  readonly towardsKey: Vec3;
  readonly key: Vec3;
  readonly ambient: Vec3;
  readonly exposure: number;
}
export const daylight: LightRig = {
  version: 1,
  towardsKey: [-0.55, 0.85, 0.42],
  key: [2.4, 1.95, 1.52],
  ambient: [0.26, 0.32, 0.45],
  exposure: 0,
};

const within = (value: number, min: number, max: number) =>
  Number.isFinite(value) && value >= min && value <= max;

function modelPoints(parts: readonly Instance[]) {
  if (
    parts.length === 0 ||
    parts.length > 128 ||
    parts.reduce((total, part) => total + part.mesh.positions.length, 0) > 250_000
  )
    throw new Error("camera_geometry_budget");
  return parts.flatMap((part) =>
    part.mesh.positions.map((p) => placePoint(p, part.offset, part.yaw)),
  );
}

export function inspectCamera(camera: Camera, aspect: number) {
  if (
    !camera.eye.every((x) => within(x, -2000, 2000)) ||
    !camera.target.every((x) => within(x, -2000, 2000)) ||
    !within(camera.fov, 15, 110) ||
    !within(aspect, 0.5, 3) ||
    !within(camera.near, 0.01, 50) ||
    !within(camera.far, camera.near + 0.1, 2000) ||
    Math.hypot(...sub(camera.target, camera.eye)) < 1e-8
  )
    throw new Error("invalid_scene_camera");
  const forward = unit(sub(camera.target, camera.eye));
  const vertical: Vec3 = Math.abs(forward[1]) > 0.99 ? [0, 0, -1] : [0, 1, 0];
  const right = unit(cross(forward, vertical));
  return {
    forward,
    right,
    up: cross(right, forward),
    verticalHalfTangent: Math.tan((camera.fov * Math.PI) / 360),
  };
}

export function cameraEvidence(parts: readonly Instance[], camera: Camera, aspect: number) {
  const basis = inspectCamera(camera, aspect);
  const points = modelPoints(parts);
  let nearest = Infinity,
    furthest = -Infinity,
    depthClipped = 0,
    outsideFrame = 0;
  for (const point of points) {
    const delta = sub(point, camera.eye),
      depth = dot(delta, basis.forward);
    nearest = Math.min(nearest, depth);
    furthest = Math.max(furthest, depth);
    if (depth < camera.near || depth > camera.far) depthClipped++;
    else if (
      Math.abs(dot(delta, basis.right)) > depth * basis.verticalHalfTangent * aspect ||
      Math.abs(dot(delta, basis.up)) > depth * basis.verticalHalfTangent
    )
      outsideFrame++;
  }
  return { vertices: points.length, depthClipped, outsideFrame, nearest, furthest };
}

export function turntable(
  parts: readonly Instance[],
  count = 12,
  aspect = 4 / 3,
): readonly Camera[] {
  if (!Number.isSafeInteger(count) || count < 4 || count > 36 || !within(aspect, 0.5, 3))
    throw new Error("turntable_budget");
  const { lo, hi } = bounds3(modelPoints(parts));
  const target: Vec3 = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2];
  const radius = Math.max(0.1, Math.hypot(...sub(hi, lo)) / 2);
  const fov = 43;
  const eyeDistance = radius * (0.55 + 1 / (Math.tan((fov * Math.PI) / 360) * Math.min(aspect, 1)));
  return Array.from({ length: count }, (_, frame): Camera => {
    const angle = (frame * 2 * Math.PI) / count;
    return {
      id: `orbit-${frame}`,
      target,
      fov,
      eye: [
        target[0] + eyeDistance * Math.sin(angle),
        target[1] + eyeDistance * 0.27,
        target[2] + eyeDistance * Math.cos(angle),
      ],
      near: Math.max(0.01, eyeDistance * 0.03),
      far: eyeDistance * 2 + radius,
    };
  });
}

/** Small linear-light reference for an opaque matte sample and a known shadow state. */
export function diffuseReference(
  normal: Vec3,
  linearColor: Vec3,
  rig: LightRig,
  visibility: number,
): Vec3 {
  if (
    (rig.version as unknown) !== 1 ||
    ![...rig.key, ...rig.ambient].every((v) => within(v, 0, 16)) ||
    !linearColor.every((v) => within(v, 0, 1)) ||
    !within(visibility, 0, 1) ||
    !within(rig.exposure, -5, 5)
  )
    throw new Error("invalid_light_rig");
  const cosine = Math.max(0, dot(unit(normal), unit(rig.towardsKey)));
  const at = (axis: 0 | 1 | 2) =>
    linearColor[axis] *
    (rig.ambient[axis] + (rig.key[axis] * cosine * visibility) / Math.PI) *
    2 ** rig.exposure;
  return [at(0), at(1), at(2)];
}
