// node bench/shaders/src/cli.ts [record]
// Prints the capability matrix, comparisons and timings for this machine's Chromium.
import { writeFileSync } from "node:fs";
import { BrowserLab, SOFTWARE_WEBGPU_ARGS } from "@generatedart/bench-browser";
import { capabilityRow, judge, ShaderLab } from "./lab.ts";
import { DEFAULTS, shaderJob } from "./shaders.ts";
import { draw, REFERENCE, toleranceFor } from "./reference.ts";

const CONFIGURATIONS: [string, string[]][] = [
  ["default options", []],
  ["software WebGPU options", [...SOFTWARE_WEBGPU_ARGS]],
  ["3D APIs disabled", ["--disable-3d-apis"]],
];
const NAMES = Object.keys(REFERENCE) as (keyof typeof REFERENCE)[];

const matrix = [];
const comparisons = [];
const timings = [];
let version = "";
for (const [configuration, args] of CONFIGURATIONS) {
  const lab = await BrowserLab.launch({ args });
  if (!(lab instanceof BrowserLab)) {
    console.log(JSON.stringify(lab));
    process.exit(3);
  }
  version = lab.version;
  try {
    const row = await capabilityRow(lab, configuration);
    matrix.push(row);
    const shaders = await ShaderLab.open(lab);
    try {
      for (const name of NAMES) {
        const job = shaderJob(name);
        const expected = draw(REFERENCE[name], DEFAULTS);
        for (const [backend, result] of [
          ["webgl2", await shaders.runWebGl(job)],
          ["webgpu", await shaders.runWebGpu(job)],
        ] as const) {
          comparisons.push({
            configuration,
            shader: name,
            backend,
            ...judge(result, expected, toleranceFor(name, DEFAULTS)),
          });
        }
      }
      for (const name of ["fbm", "fbm-fast"] as const) {
        const job = shaderJob(name, { width: 512, height: 512 });
        timings.push({
          configuration,
          shader: name,
          size: "512x512",
          ...(await shaders.time(job)),
        });
      }
    } finally {
      await shaders.close();
    }
  } finally {
    await lab.close();
  }
}
const report = {
  evidenceClass: "synthetic",
  browser: `chromium ${version}`,
  note: "Software rendering on a shared 4-core machine. These are not GPU measurements.",
  notRun: [
    { configuration: "hardware GPU", outcome: "blocked", reason: "no_hardware_adapter_here" },
    { configuration: "Firefox", outcome: "blocked", reason: "browser_not_installed" },
    { configuration: "WebKit", outcome: "blocked", reason: "browser_not_installed" },
  ],
  matrix,
  comparisons,
  timings,
};
const text = `${JSON.stringify(report, null, 2)}\n`;
if (process.argv[2] === "record") {
  writeFileSync(new URL("../results/software-chromium.json", import.meta.url), text);
  console.log("recorded");
} else process.stdout.write(text);
