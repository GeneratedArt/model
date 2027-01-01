import { adapterClass, BrowserLab, SOFTWARE_WEBGPU_ARGS } from "../../browser/src/index.ts";
import { TEXTURE_MARCH, packRay } from "./shader.ts";
import { generateGrid, march } from "./volume.ts";
import { VOLUME_DEVICE_PAGE } from "./device-page.ts";

const tolerance = 0.007; // Includes finite R8 texture filter precision.
const tint = [0.2, 0.65, 0.38] as const;
const tintSpan = { low: tint, high: tint };
const step = 0.127;
const gain = 1.8;
const shape = [3, 2, 4] as const;
const voxels = [25, 115, 186, 208].flatMap((base) => [
  base,
  base + 7,
  base + 14,
  base + 21,
  base + 28,
  base + 35,
]);
const fixture = { width: 8, height: 8, shape, step, gain };

function reference() {
  const grid = generateGrid({
    version: 1,
    form: "slab",
    shape,
    origin: [0, 0, 0],
    spacing: [1, 1, 1],
    tick: 0,
    period: 1,
    density: 0,
  });
  grid.values.set(voxels.map((value) => value / 255));
  const result = march(
    grid,
    { origin: [1, 0.35, -1], direction: [0, 0, 1] },
    {
      expectedTick: 0,
      step,
      gain,
      ...tintSpan,
      clip: null,
      earlyExit: false,
    },
  );
  if (result.status !== "complete") throw new Error("invalid_volume_benchmark_reference");
  return [...result.color, result.alpha];
}

interface Observation {
  outcome: "observed";
  values: number[];
  adapter: string | null;
  adapterClass: "software" | null;
  frames: number;
  warmup: number;
  bytes: Record<string, number>;
  medianFrameReadbackMs: number;
}

export function compareDevicePixels(values: readonly number[], expected: readonly number[]) {
  if (
    values.length !== fixture.width * fixture.height * 4 ||
    expected.length !== 4 ||
    !values.every(Number.isFinite) ||
    !expected.every(Number.isFinite)
  )
    throw new Error("invalid_volume_device_readback");
  const maxAbsoluteError = Math.max(
    ...values.map((value, i) => Math.abs(value - (expected[i % 4] ?? 0))),
  );
  return {
    outcome: maxAbsoluteError <= tolerance ? "match" : "drift",
    maxAbsoluteError,
    tolerance,
  };
}

export async function volumeDeviceBenchmark(software: boolean) {
  const lab = await BrowserLab.launch({ args: software ? [...SOFTWARE_WEBGPU_ARGS] : [] });
  if (!(lab instanceof BrowserLab)) return lab;
  try {
    const opened = await lab.open({
      files: new Map([["index.html", new TextEncoder().encode("<!doctype html><body></body>")]]),
      width: fixture.width,
      height: fixture.height,
      clock: "real",
      headScript: VOLUME_DEVICE_PAGE,
    });
    try {
      // UV coordinates place the physical lattice corners on texel centers.
      const packed = packRay([1.5 / 3, 0.85 / 2, 0.5 / 4], [0, 0, 1 / 4], tint, step, 3, gain);
      const expected = reference();
      const observations = [];
      for (const [backend, fragment] of [
        ["webgl", TEXTURE_MARCH.glsl],
        ["webgpu", TEXTURE_MARCH.wgsl],
      ] as const) {
        try {
          const report = await opened.page.evaluate<
            Observation | { outcome: "blocked"; reason: string }
          >(
            `volumeDevice.${backend}(${JSON.stringify(fragment)}, ${JSON.stringify(voxels)}, ${JSON.stringify([...packed])})`,
          );
          if (report.outcome === "blocked") observations.push({ backend, ...report });
          else {
            const { values, ...details } = report;
            observations.push({
              backend,
              ...details,
              adapterClass: report.adapterClass ?? adapterClass(report.adapter),
              comparison: compareDevicePixels(values, expected),
              observedFirstPixel: values.slice(0, 4),
            });
          }
        } catch (error) {
          observations.push({
            backend,
            outcome: "error",
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      }
      return {
        evidenceClass: "synthetic",
        browser: lab.version,
        configuration: software ? "software-requested" : "default",
        fixture,
        expected,
        observations,
      };
    } finally {
      await opened.close();
    }
  } finally {
    await lab.close();
  }
}

if (import.meta.main) {
  const output = await volumeDeviceBenchmark(process.argv.includes("--software"));
  console.log(JSON.stringify(output, null, 2));
  if (!("observations" in output)) process.exitCode = 3;
  else if (
    output.observations.some(
      (result) =>
        result.outcome === "error" ||
        ("comparison" in result && result.comparison.outcome === "drift"),
    )
  )
    process.exitCode = 1;
  else if (!output.observations.some((result) => result.outcome === "observed"))
    process.exitCode = 3;
}
