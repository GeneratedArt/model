import { BrowserLab, SOFTWARE_WEBGPU_ARGS } from "../../browser/src/index.ts";
import { ShaderLab } from "../../shaders/src/lab.ts";
import { repairShaderFixture } from "../../shaders/src/repair.ts";
import { MIN_FRAMES, percentile, summarize } from "../../shaders/src/timing.ts";
import { inspectDevice } from "./browser.ts";
import { inspectField } from "./fields.ts";

/** Only known original fixtures. Each observation creates its own device or context and reads every pass. */
const lab = await BrowserLab.launch({ args: [...SOFTWARE_WEBGPU_ARGS] });
if ("outcome" in lab) {
  console.log(JSON.stringify(lab));
  process.exitCode = 3;
} else {
  try {
    let mismatches = 0;
    const cells = [];
    for (const [width, height] of [
      [32, 24],
      [64, 48],
      [128, 96],
    ] as const) {
      for (const name of ["blur", "feedback"] as const) {
        const timings = [];
        for (const api of ["webgl2", "webgpu"] as const) {
          const samples = [];
          for (let run = 0; run <= MIN_FRAMES; run++) {
            const result = await inspectDevice(lab, name, width, height, 17, undefined, api, {
              timing: true,
            });
            samples.push(result);
            if (
              result.status !== "ran" ||
              result.divergence !== null ||
              result.liveInputs.length > 0
            )
              break;
          }
          const [first, ...repeated] = samples;
          const accepted = repeated.flatMap((r) =>
            r.status === "ran" && r.divergence === null && r.liveInputs.length === 0
              ? [r.elapsedMs]
              : [],
          );
          if (
            !first ||
            first.status !== "ran" ||
            first.divergence !== null ||
            first.liveInputs.length > 0 ||
            accepted.length !== MIN_FRAMES
          )
            mismatches++;
          const deviceTimes = repeated.flatMap((r) =>
            r.status === "ran" &&
            r.divergence === null &&
            r.liveInputs.length === 0 &&
            r.deviceTime !== null
              ? [r.deviceTime]
              : [],
          );
          timings.push({
            api,
            observation:
              first?.status === "ran"
                ? {
                    elapsedMs: first.elapsedMs,
                    deviceTimeNs: first.deviceTime,
                    adapter: first.adapter,
                    classification: first.classification,
                    shaderRevision: first.shaderRevision,
                    adapterFingerprint: first.adapterFingerprint,
                    features: first.features ?? null,
                    precision: first.precision,
                    requestedBytes: first.resourceBytes,
                    peakPlannedBytes: first.peakPlannedBytes,
                    passes: first.comparison.passes,
                    divergence: first.divergence,
                    external: first.liveInputs,
                  }
                : first,
            repeatedMs: accepted,
            repeatTiming: summarize(accepted),
            deviceTime:
              deviceTimes.length === MIN_FRAMES
                ? {
                    clock: "device-ns",
                    samples: deviceTimes.length,
                    p50: percentile(deviceTimes, 0.5),
                    p95: percentile(deviceTimes, 0.95),
                  }
                : null,
          });
        }
        cells.push({ width, height, name, seed: 17, timings });
      }
    }
    const fields = [];
    for (const target of ["glsl-es", "wgsl"] as const) {
      for (const effect of ["texture", "raymarch", "volume"] as const) {
        const observation = await inspectField(lab, effect, target);
        if (
          observation.status !== "ran" ||
          observation.outside !== 0 ||
          observation.external.length > 0
        )
          mismatches++;
        fields.push({ target, effect, observation });
      }
    }
    const shaders = await ShaderLab.open(lab);
    try {
      const repairs = [];
      for (const name of [
        "glsl-compile-typo",
        "wgsl-compile-typo",
        "glsl-dropped-octave",
      ] as const) {
        const repair = await repairShaderFixture(shaders, name);
        if (repair.status !== "verified") mismatches++;
        repairs.push({ name, repair });
      }
      console.log(
        JSON.stringify(
          {
            version: 1,
            browser: lab.version,
            evidenceClass: "synthetic",
            timing: "browser wall time, context or device setup through full pass readback",
            supervisorPeakRssKiB: process.resourceUsage().maxRSS,
            physicalGpuQualified: false,
            mismatches,
            cells,
            fields,
            repairs,
          },
          null,
          2,
        ),
      );
      if (mismatches > 0) process.exitCode = 2;
    } finally {
      await shaders.close();
    }
  } finally {
    await lab.close();
  }
}
