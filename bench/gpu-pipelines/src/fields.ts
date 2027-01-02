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
import { compareLinearReadback } from "../../visual/src/readback.ts";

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
    const tolerance = FIELD_PROFILES[effect].tolerance;
    const expected = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const sample = sampleField(effect, uniforms, (x + 0.5) / width, (y + 0.5) / height);
        if (
          sample.length !== 4 ||
          !sample.every((value) => Number.isFinite(value) && value >= 0 && value <= 1)
        )
          return { status: "binding_error" as const, reason: "cpu_reference_value" };
        expected.set(
          sample.map((value) => Math.round(value * 255)),
          (y * width + x) * 4,
        );
      }
    }
    const visual = compareLinearReadback(expected, pixels, width, height, tolerance);
    if (visual.status === "refused")
      return { status: "binding_error" as const, reason: visual.reason };
    return {
      ...facts,
      effect,
      target,
      tolerance,
      maximumDelta: visual.maximumDelta,
      outside: visual.outside,
      visual,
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
