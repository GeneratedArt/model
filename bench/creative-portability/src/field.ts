import {
  authorShader,
  packUniforms,
  sampleField,
  type ShaderTarget,
  type Uniforms,
} from "../../../labs/shader-authoring/src/shaders.ts";
import { sha256 } from "../../../packages/contracts/src/index.ts";

type FieldEffect = "gradient" | "distance";
const tolerance = 0.00002;

/** Lower a fixture field to either shader profile with the same canonical sample grid. */
export function portField(effect: FieldEffect, target: ShaderTarget, uniforms: Uniforms) {
  const bytes = packUniforms(uniforms);
  const shader = authorShader(target, effect);
  if (shader.status !== "generated") throw new Error("unsupported_field_profile");
  const pairs = [
    [0, 0],
    [1, 0],
    [0, 1],
    [1, 1],
    [0.25, 0.5],
    [0.5, 0.5],
    [0.75, 0.25],
  ] as const;
  const pixels = pairs.map(([x, y]) => ({
    col: Math.floor(x * (uniforms.width - 1)),
    row: Math.floor(y * (uniforms.height - 1)),
  }));
  const expected = pixels.map(({ col, row }) => ({
    col,
    row,
    rgba: sampleField(
      effect,
      uniforms,
      (col + 0.5) / uniforms.width,
      (row + 0.5) / uniforms.height,
    ),
  }));
  return { shader, uniforms: bytes, uniformDigest: sha256(bytes), expected, tolerance };
}

/** A numeric comparison only. Host qualification and receipt origin stay with the approved runner. */
export function compareField(
  plan: ReturnType<typeof portField>,
  seen: {
    readonly shaderDigest: string;
    readonly uniformDigest: string;
    readonly origin: "top-left" | "bottom-left";
    readonly samples: readonly {
      readonly col: number;
      readonly row: number;
      readonly rgba: readonly number[];
    }[];
  },
) {
  if (
    seen.shaderDigest !== plan.shader.digest ||
    seen.uniformDigest !== plan.uniformDigest ||
    sha256(plan.uniforms) !== plan.uniformDigest
  )
    return { status: "refused" as const, reason: "field_trace_scope" };
  const origin: unknown = seen.origin;
  if (origin !== "top-left" && origin !== "bottom-left")
    return { status: "refused" as const, reason: "unknown_field_origin" };
  const height = new DataView(plan.uniforms.buffer, plan.uniforms.byteOffset).getFloat32(4, true);
  if (seen.samples.length !== plan.expected.length)
    return { status: "differs" as const, reason: "field_sample_count" };
  const failures = plan.expected.flatMap(({ col, row, rgba }, i) => {
    const sample = seen.samples[i];
    if (
      !sample ||
      sample.col !== col ||
      sample.row !== (origin === "bottom-left" ? height - 1 - row : row) ||
      sample.rgba.length !== rgba.length ||
      rgba.some(
        (expected, channel) =>
          !Number.isFinite(sample.rgba[channel]) ||
          Math.abs(expected - (sample.rgba[channel] ?? NaN)) > tolerance,
      )
    )
      return [i];
    return [];
  });
  return { status: failures.length > 0 ? ("differs" as const) : ("matches" as const), failures };
}
