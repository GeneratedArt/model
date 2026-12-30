import { readFileSync } from "node:fs";
import { adapterClass, type BrowserLab } from "../../browser/src/index.ts";
import { fixture, firstDivergence, originalInputs, reference } from "./fixtures.ts";
import { planPipeline } from "./graph.ts";
import { VERTEX_GLSL, FRAGMENT_GLSL, COMPUTE_WGSL } from "./shaders.ts";

type BrowserFixture = "blur" | "feedback" | "particles" | "reduction";
type DeviceReading =
  | {
      status: "ran";
      api: "webgl2" | "webgpu";
      adapter: string | null;
      fallback: boolean | null;
      precision: "u32";
      elapsedMs: number;
      resourceBytes: number;
      deviceTime: null;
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
export async function inspectDevice(
  lab: BrowserLab,
  name: BrowserFixture,
  width: number,
  height: number,
  seed: number,
  maximum = 8 * 1024 * 1024,
) {
  if (!["blur", "feedback", "particles", "reduction"].includes(name))
    throw new Error("unknown_browser_pipeline");
  const p = fixture(name, width, height),
    layout = planPipeline(p, maximum),
    values = originalInputs(width, height, seed);
  const bytes =
    name === "blur"
      ? 3 * width * height * 4
      : name === "feedback"
        ? 4 * width * height * 4
        : 16 + width * height * 4 + (name === "particles" ? width * height : 1) * 8;
  if (bytes > maximum) throw new Error("browser_allocation_budget");
  const input = {
    name,
    width,
    height,
    inputs: { source: [...values.source], history: [...values.history] },
    vertex: VERTEX_GLSL,
    fragment: FRAGMENT_GLSL,
    compute: COMPUTE_WGSL,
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
    const classification = seen.fallback === true ? "software" : adapterClass(seen.adapter);
    return {
      ...seen,
      classification,
      layout: layout.digest,
      peakPlannedBytes: layout.bytes,
      liveInputs: await source.externalInputs(),
      divergence: firstDivergence(
        reference(p, seed),
        seen.logicalPasses.map(({ id, values }) => ({ id, values: Uint32Array.from(values) })),
      ),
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
