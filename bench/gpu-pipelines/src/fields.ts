import { readFileSync } from "node:fs";
import { FIELD_PROFILES, type FieldEffect } from "../../../labs/shader-authoring/src/fields.ts";
import {
  authorShader,
  packUniforms,
  sampleField,
  type ShaderTarget,
  type Uniforms,
} from "../../../labs/shader-authoring/src/shaders.ts";
import { adapterClass, type BrowserLab } from "../../browser/src/index.ts";

const uniforms: Uniforms = {
  width: 32,
  height: 24,
  phase: 0.25,
  gain: 0.75,
  colour: [1, 0.5, 0.25, 1],
};
const files = new Map([
  [
    "index.html",
    new TextEncoder().encode(
      '<!doctype html><meta charset="utf-8"><script src="fields.js"></script>',
    ),
  ],
  ["fields.js", readFileSync(new URL("../fixtures/fields.js", import.meta.url))],
]);
type Reading =
  | {
      status: "ran";
      pixels: number[];
      elapsedMs: number;
      adapter: string | null;
      fallback: boolean | null;
    }
  | {
      status: "unavailable" | "compile_error" | "link_error" | "binding_error" | "device_error";
      reason: string;
      file?: string;
    };

/** A closed fixture lane. Generated source and uniform payloads come from the selected profile only. */
export async function inspectField(lab: BrowserLab, effect: FieldEffect, target: ShaderTarget) {
  if (!Object.hasOwn(FIELD_PROFILES, effect)) throw new Error("unknown_field_fixture");
  const artifact = authorShader(target, effect);
  if (artifact.status !== "generated") throw new Error("unknown_field_profile");
  const { width, height } = uniforms;
  const page = await lab.open({ files, width, height, clock: "real", deadlineMs: 15000 });
  try {
    const reading = await page.page.evaluate<Reading>(
      `globalThis.runField(${JSON.stringify({
        target,
        width,
        height,
        vertex: artifact.files["field.vert"],
        fragment: artifact.files["field.frag"],
        wgsl: artifact.files["field.wgsl"],
        uniformBytes: [...packUniforms(uniforms)],
      })})`,
    );
    if (reading.status !== "ran") return reading;
    const { pixels, ...facts } = reading;
    if (
      pixels.length !== width * height * 4 ||
      pixels.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
    )
      return { status: "binding_error" as const, reason: "rgba8_readback_shape" };
    const tolerance = FIELD_PROFILES[effect].tolerance;
    let maximumDelta = 0;
    let outside = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const expected = sampleField(effect, uniforms, (x + 0.5) / width, (y + 0.5) / height);
        for (const [channel, value] of expected.entries()) {
          const index = (y * width + x) * 4 + channel;
          const delta = Math.abs((pixels[index] ?? NaN) - Math.round(value * 255));
          maximumDelta = Math.max(maximumDelta, delta);
          if (delta > tolerance) outside++;
        }
      }
    }
    return {
      ...facts,
      effect,
      target,
      tolerance,
      maximumDelta,
      outside,
      artifactDigest: artifact.digest,
      classification:
        reading.fallback === true ? ("software" as const) : adapterClass(reading.adapter),
      precision: "f32-to-linear-rgba8" as const,
      evidenceClass: "synthetic" as const,
      external: await page.externalInputs(),
      physicalGpuQualified: false,
    };
  } finally {
    await page.close();
  }
}
