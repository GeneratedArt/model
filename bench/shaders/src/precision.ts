/** Numeric guarantees need a pinned source. Empirical precision remains scoped to its device. */
export const PRECISION_CONTRACT = {
  version: 1,
  glsl: {
    revision: "GLSL ES 3.00",
    sineError: null,
    spec: "https://registry.khronos.org/OpenGL/specs/es/3.0/GLSL_ES_Specification_3.00.pdf",
  },
  wgsl: {
    revision: "WGSL",
    sineError: null,
    spec: "https://www.w3.org/TR/WGSL/#accuracy-of-built-in-functions",
  },
} as const;

export function preflightField(
  settings: {
    readonly width: number;
    readonly height: number;
    readonly scale: number;
    readonly denominator: number;
    readonly uniformBytes: number;
  },
  expectedBytes: number,
) {
  const faults: string[] = [];
  if (
    ![settings.width, settings.height].every((n) => Number.isInteger(n) && n >= 1 && n <= 512) ||
    settings.width * settings.height > 262144
  )
    faults.push("surface_budget");
  if (!Number.isFinite(settings.scale) || settings.scale <= 0 || settings.scale > 128)
    faults.push("nonfinite_or_unqualified_scale");
  if (!Number.isFinite(settings.denominator) || Math.abs(settings.denominator) < 2 ** -20)
    faults.push("division_cancellation");
  if (
    !Number.isSafeInteger(expectedBytes) ||
    expectedBytes < 16 ||
    expectedBytes % 16 !== 0 ||
    settings.uniformBytes !== expectedBytes
  )
    faults.push("uniform_buffer_layout");
  return {
    status: faults.length > 0 ? ("blocked" as const) : ("ready" as const),
    faults,
    sineGuarantee: null,
  };
}
