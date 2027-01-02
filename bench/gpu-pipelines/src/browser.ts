import { readFileSync } from "node:fs";
import { structuredDigest } from "../../../packages/contracts/src/index.ts";
import { adapterClass, type BrowserLab } from "../../browser/src/index.ts";
import { comparePassReadback, fixture, originalInputs, reference } from "./fixtures.ts";
import { planPipeline } from "./graph.ts";
import { VERTEX_GLSL, FRAGMENT_GLSL, COMPUTE_WGSL } from "./shaders.ts";

export type BrowserFixture = "blur" | "feedback" | "particles" | "reduction";
export type Graphics = "webgl2" | "webgpu";
type DeviceReading =
  | {
      status: "ran";
      api: "webgl2" | "webgpu";
      adapter: string | null;
      fallback: boolean | null;
      precision: "u32";
      elapsedMs: number;
      resourceBytes: number;
      features?: string[];
      deviceTime: number | null;
      timestampBytes?: number;
      logicalPasses: { id: string; values: number[] }[];
    }
  | {
      status:
        | "unavailable"
        | "compile_error"
        | "link_error"
        | "validation_error"
        | "device_error"
        | "gl_error"
        | "context_lost";
      reason?: string;
    };
const encode = new TextEncoder();
const page = new Map([
  [
    "index.html",
    encode.encode(
      "<!doctype html><meta charset=utf-8><title>Pipeline fixture</title><script src=fixture.js></script>",
    ),
  ],
  ["fixture.js", readFileSync(new URL("../fixtures/device.js", import.meta.url))],
]);
/** Conservative application allocation. Driver headroom belongs to the host broker. */
export function deviceFixturePlan(
  name: BrowserFixture,
  width: number,
  height: number,
  graphics: Graphics,
  maximum = 8 * 1024 * 1024,
  timing = false,
) {
  if (!["blur", "feedback", "particles", "reduction"].includes(name))
    throw new Error("unknown_browser_pipeline");
  if (!["webgl2", "webgpu"].includes(graphics)) throw new Error("unknown_graphics_api");
  if (graphics === "webgl2" && (name === "particles" || name === "reduction"))
    throw new Error("webgl2_has_no_compute_stage");
  const pipeline = fixture(name, width, height);
  const layout = planPipeline(pipeline, maximum);
  const cells = width * height;
  const outputs = name === "reduction" ? 1 : cells;
  const bytes =
    graphics === "webgl2"
      ? (name === "blur" ? 3 : 4) * cells * 4
      : (name === "feedback" ? 2 : 1) * cells * 4 + pipeline.passes.length * (16 + outputs * 8);
  const timestampLimit = graphics === "webgpu" && timing ? pipeline.passes.length * 32 : 0;
  if (bytes + timestampLimit > maximum) throw new Error("browser_allocation_budget");
  const shaders =
    graphics === "webgpu"
      ? { compute: COMPUTE_WGSL }
      : { vertex: VERTEX_GLSL, fragment: FRAGMENT_GLSL };
  return {
    pipeline,
    layout,
    bytes,
    timestampLimit,
    shaderRevision: structuredDigest("gpu-pipelines/v1/shaders", shaders),
    harnessDigest: structuredDigest(
      "gpu-pipelines/v1/harness",
      [...page].map(([file, bytes]) => [file, Buffer.from(bytes).toString("base64")]),
    ),
  };
}

export async function inspectDevice(
  lab: BrowserLab,
  name: BrowserFixture,
  width: number,
  height: number,
  seed: number,
  maximum = 8 * 1024 * 1024,
  api?: Graphics,
  options?: { readonly adapter?: string; readonly timing: boolean },
) {
  const graphics = api ?? (name === "blur" || name === "feedback" ? "webgl2" : "webgpu");
  if (graphics === "webgl2" && (name === "particles" || name === "reduction"))
    return { status: "unavailable" as const, reason: "webgl2_has_no_compute_stage" };
  const plan = deviceFixturePlan(name, width, height, graphics, maximum, options?.timing);
  const { pipeline: p, layout, bytes, timestampLimit } = plan;
  const values = originalInputs(width, height, seed);
  const input = {
    name,
    api: graphics,
    width,
    height,
    inputs: { source: [...values.source], history: [...values.history] },
    vertex: VERTEX_GLSL,
    fragment: FRAGMENT_GLSL,
    compute: COMPUTE_WGSL,
    expectedAdapter: options?.adapter,
    useTimestamps: options?.timing === true,
  };
  const source = await lab.open({
    files: page,
    width: 32,
    height: 32,
    clock: "real",
    deadlineMs: 15000,
  });
  try {
    const seen = await source.page.evaluate<DeviceReading>(
      `globalThis.runFixture(${JSON.stringify(input)})`,
    );
    if (seen.status !== "ran") return seen;
    const timestampBytes = seen.timestampBytes ?? 0;
    if (
      seen.api !== graphics ||
      seen.resourceBytes !== bytes + timestampBytes ||
      (timestampBytes !== 0 && timestampBytes !== timestampLimit) ||
      (seen.deviceTime !== null && (!Number.isSafeInteger(seen.deviceTime) || seen.deviceTime <= 0))
    )
      return { status: "validation_error" as const, reason: "device_receipt_resources" };
    const classification = seen.fallback === true ? "software" : adapterClass(seen.adapter);
    if (
      options?.adapter !== undefined &&
      (seen.adapter !== options.adapter || classification !== "hardware")
    )
      return { status: "unavailable" as const, reason: "adapter_identity_changed" };
    const comparison = comparePassReadback(reference(p, seed), seen.logicalPasses);
    if (comparison.status !== "compared")
      return { status: "validation_error" as const, reason: comparison.reason };
    return {
      ...seen,
      classification,
      evidenceClass: "synthetic" as const,
      shaderRevision: plan.shaderRevision,
      harnessDigest: plan.harnessDigest,
      adapterFingerprint: structuredDigest("gpu-pipelines/v1/adapter", {
        api: seen.api,
        adapter: seen.adapter,
        fallback: seen.fallback,
        browser: lab.version,
        features: seen.features ?? [],
      }),
      layout: layout.digest,
      peakPlannedBytes: layout.bytes,
      liveInputs: await source.externalInputs(),
      comparison,
      divergence: comparison.divergence,
      browser: lab.version,
      physicalGpuQualified: false,
    };
  } finally {
    await source.close();
  }
}

export async function inspectVertex(lab: BrowserLab) {
  const { DISPLACE_WGSL } = await import("./shaders.ts");
  const source = await lab.open({
    files: page,
    width: 64,
    height: 40,
    clock: "real",
    deadlineMs: 15000,
  });
  try {
    const reading = await source.page.evaluate<
      | {
          status: "ran";
          values: number[];
          width: number;
          height: number;
          precision: string;
          fallback: boolean;
          adapter: string;
        }
      | { status: "compile_error" | "unavailable" | "device_error"; reason: string }
    >(`globalThis.runVertex(${JSON.stringify(DISPLACE_WGSL)})`);
    if (reading.status !== "ran") return reading;
    const marks = [
      [10, 8],
      [32, 12],
      [50, 24],
    ].map(([x = 0, y = 0]) => {
      const centerX = x + 3,
        centerY = y + 3 + 2 * (Math.sin(x + 0.25) + Math.sin(x + 6 + 0.25));
      const row = reading.height - 1 - Math.floor(centerY);
      const at = (row * reading.width + centerX) * 4;
      const paint = reading.values.slice(at, at + 4);
      return {
        x: centerX,
        y: row,
        paint,
        match:
          paint.length === 4 &&
          paint.every((channel, i) => Math.abs(channel - ([26, 179, 128, 255][i] ?? 0)) <= 1),
      };
    });
    return {
      status: "ran" as const,
      marks,
      adapter: reading.adapter,
      classification: reading.fallback ? "software" : adapterClass(reading.adapter),
      precision: reading.precision,
      browser: lab.version,
      physicalGpuQualified: false,
      external: await source.externalInputs(),
    };
  } finally {
    await source.close();
  }
}
