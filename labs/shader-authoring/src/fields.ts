export const FIELD_PROFILES = {
  texture: { steps: 1, tolerance: 1 },
  raymarch: { steps: 49, tolerance: 2 },
  volume: { steps: 32, tolerance: 2 },
} as const;
export type FieldEffect = keyof typeof FIELD_PROFILES;
export const MAX_FIELD_EVALUATIONS = 4_194_304;

export const GLSL_FIELDS: Record<FieldEffect, string> = {
  texture: `ivec2 cell = ivec2(floor(uv * 16.0));
  int slot = (cell.x * 3 + cell.y * 5 + int(floor(phase * 8.0))) & 7;
  float value = min(1.0, float(slot) * gain / 7.0);`,
  raymarch: `vec2 xy = uv * 2.0 - 1.0;
  float value = 0.0;
  if (length(xy) <= 0.55) {
    // The front half of this sphere brackets the first surface, including grazing rays.
    float near = -0.625;
    float far = 0.0;
    for (int step = 1; step <= 32; ++step) {
      float z = -0.625 + float(step) * (0.625 / 32.0);
      if (length(vec3(xy, z)) - 0.55 <= 0.0) {
        far = z;
        break;
      }
      near = z;
    }
    for (int refine = 0; refine < 16; ++refine) {
      float mid = (near + far) * 0.5;
      if (length(vec3(xy, mid)) - 0.55 <= 0.0) far = mid;
      else near = mid;
    }
    value = min(1.0, gain * (0.25 + 0.75 * clamp(-far / 0.55, 0.0, 1.0)));
  }`,
  volume: `vec2 xy = uv * 2.0 - 1.0;
  float radial = 0.64 - dot(xy, xy);
  float opacity = 0.0;
  for (int step = 0; step < 32; ++step) {
    float z = -1.0 + (float(step) + 0.5) / 16.0;
    opacity += max(0.0, radial - z * z) / 16.0;
  }
  float value = 1.0 - exp(-opacity * gain);`,
};

export const WGSL_FIELDS: Record<FieldEffect, string> = {
  texture: `let cell = vec2i(floor(uv * 16.0));
  let slot = (cell.x * 3 + cell.y * 5 + i32(floor(scene.phase * 8.0))) & 7;
  let value = min(1.0, f32(slot) * scene.gain / 7.0);`,
  raymarch: `let xy = uv * 2.0 - 1.0;
  var value = 0.0;
  if (length(xy) <= 0.55) {
    // The front half of this sphere brackets the first surface, including grazing rays.
    var near = -0.625;
    var far = 0.0;
    for (var step = 1; step <= 32; step += 1) {
      let z = -0.625 + f32(step) * (0.625 / 32.0);
      if (length(vec3f(xy, z)) - 0.55 <= 0.0) {
        far = z;
        break;
      }
      near = z;
    }
    for (var refine = 0; refine < 16; refine += 1) {
      let mid = (near + far) * 0.5;
      if (length(vec3f(xy, mid)) - 0.55 <= 0.0) { far = mid; }
      else { near = mid; }
    }
    value = min(1.0, scene.gain * (0.25 + 0.75 * clamp(-far / 0.55, 0.0, 1.0)));
  }`,
  volume: `let xy = uv * 2.0 - 1.0;
  let radial = 0.64 - dot(xy, xy);
  var opacity = 0.0;
  for (var step = 0; step < 32; step += 1) {
    let z = -1.0 + (f32(step) + 0.5) / 16.0;
    opacity += max(0.0, radial - z * z) / 16.0;
  }
  let value = 1.0 - exp(-opacity * scene.gain);`,
};

/** The sphere uses a closed-form intersection and the volume uses an analytic density integral. */
export function sampleExtraField(
  effect: FieldEffect,
  x: number,
  y: number,
  gain: number,
  phase: number,
) {
  if (effect === "texture")
    return Math.min(
      1,
      (((Math.floor(x * 16) * 3 + Math.floor(y * 16) * 5 + Math.floor(phase * 8)) % 8) * gain) / 7,
    );
  const squared = (2 * x - 1) ** 2 + (2 * y - 1) ** 2;
  if (effect === "raymarch") {
    return squared > 0.55 ** 2
      ? 0
      : Math.min(1, gain * (0.25 + 0.75 * Math.sqrt(1 - squared / 0.55 ** 2)));
  }
  return -Math.expm1(-gain * (4 / 3) * Math.max(0, 0.64 - squared) ** 1.5);
}
