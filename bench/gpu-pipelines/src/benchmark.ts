import { BrowserLab, SOFTWARE_WEBGPU_ARGS, probeWebGpu } from "../../browser/src/index.ts";
import { ShaderLab, judge } from "../../shaders/src/lab.ts";
import { REFERENCE, draw, toleranceFor } from "../../shaders/src/reference.ts";
import { shaderJob } from "../../shaders/src/shaders.ts";

/** CLI for original checked-in fixtures. No caller-supplied shader, file or environment identity. */
const lab = await BrowserLab.launch({ args: [...SOFTWARE_WEBGPU_ARGS] });
if ("outcome" in lab) {
  console.log(JSON.stringify(lab));
  process.exitCode = 3;
} else {
  try {
    const webgpu = await probeWebGpu(lab);
    const shader = await ShaderLab.open(lab);
    try {
      const capabilities = await shader.capabilities();
      const cells = [];
      for (const [width, height] of [
        [32, 24],
        [64, 48],
        [128, 96],
      ] as const) {
        for (const name of ["gradient", "value-noise"] as const) {
          const settings = { width, height, seed: 17, scale: name === "gradient" ? 6 : 19 };
          const job = shaderJob(name, settings);
          const started = performance.now();
          const seen = await shader.runWebGl(job);
          const coldMs = performance.now() - started;
          const comparison = judge(
            seen,
            draw(REFERENCE[name], settings),
            toleranceFor(name, settings),
          );
          const timing =
            comparison.outcome === "match"
              ? await shader.time(job, { frames: 24, warmup: 6, budgetMs: 4000 })
              : null;
          cells.push({ name, settings, coldMs, comparison, timing });
        }
      }
      console.log(
        JSON.stringify(
          {
            version: 1,
            browser: lab.version,
            capabilities,
            webgpu,
            cells,
            physicalGpuQualified: false,
            supervisorPeakRssKiB: process.resourceUsage().maxRSS,
          },
          null,
          2,
        ),
      );
      if (cells.some((cell) => cell.comparison.outcome !== "match")) process.exitCode = 2;
    } finally {
      await shader.close();
    }
  } finally {
    await lab.close();
  }
}
