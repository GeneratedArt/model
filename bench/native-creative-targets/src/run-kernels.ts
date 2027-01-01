import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256, structuredDigest } from "../../../packages/contracts/src/index.ts";
import { simulate, type Workload } from "./workload.ts";

type Lane = "cpp" | "rust";
const matrix = (
  [
    [96, 64],
    [192, 128],
  ] as const
).flatMap(([width, height]) =>
  [16, 64, 256].map((count) => {
    const workload: Workload = {
      version: 1,
      fixedHz: 60,
      seed: 2027,
      width,
      height,
      count,
      ticks: 48,
    };
    const events = [
      { tick: 0, xPixels: 41, yPixels: 12 },
      { tick: 47, xPixels: 11, yPixels: 38 },
    ];
    return { workload, events };
  }),
);
const fixture =
  [
    String(matrix.length),
    ...matrix.flatMap(({ workload: w, events }) => [
      [w.width, w.height, w.seed, w.count, w.ticks, events.length].join(" "),
      ...events.map(({ tick, xPixels, yPixels }) => `${tick} ${xPixels} ${yPixels}`),
    ]),
  ].join("\n") + "\n";

/** Build and measure the checked-in CPU kernels. SDKs and graphics devices are outside this run. */
export function runNativeKernels(lane: Lane) {
  const tool = lane === "cpp" ? "g++" : (process.env["GART_RUSTC"] ?? "rustc");
  const version = spawnSync(tool, ["--version"], { encoding: "utf8", timeout: 5000 });
  if ((version.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT")
    return { status: "unavailable" as const, reason: "compiler_missing", lane };
  if (version.status !== 0) throw new Error("compiler_version_probe_failed");
  const directory = mkdtempSync(join(tmpdir(), "gart-native-cpu-"));
  try {
    const binary = join(directory, "compare");
    const source = fileURLToPath(
      new URL(lane === "cpp" ? "probe.cpp" : "probe.rs", import.meta.url),
    );
    const args = lane === "cpp" ? ["-std=c++17", "-O2"] : ["--edition=2021", "-O"];
    const built = spawnSync(tool, [...args, source, "-o", binary], {
      encoding: "utf8",
      cwd: directory,
      timeout: 20000,
      maxBuffer: 256_000,
    });
    if (built.status !== 0) throw new Error("native_cpu_build_failed");
    const attempts = ["cold", "repeat", "repeat"] as const;
    const runs = attempts.map((kind) => {
      const start = performance.now();
      const run = spawnSync(binary, [], {
        cwd: directory,
        input: fixture,
        encoding: "utf8",
        timeout: 10000,
        maxBuffer: 512_000,
      });
      if (run.status !== 0) throw new Error("native_cpu_run_failed");
      const rows = run.stdout.trim().split("\n");
      if (rows.length !== matrix.length) throw new Error("native_cpu_rows_missing");
      const cases = matrix.map(({ workload, events }, i) => {
        const values = rows[i]?.trim().split(/\s+/u).map(Number);
        if (
          !values ||
          values.length !== 2 + 4 * workload.count ||
          !values.every(Number.isSafeInteger) ||
          Number(values[0]) < 0 ||
          Number(values[1]) < 0
        )
          throw new Error("invalid_native_cpu_row");
        const expected = simulate(workload, events);
        const particles = expected.particles.map(({ id }) => {
          const [x = NaN, y = NaN, vx = NaN, vy = NaN] = values.slice(2 + 4 * id, 6 + 4 * id);
          return { id, x, y, vx, vy };
        });
        const digest = structuredDigest("native-creative/v1/particles", particles);
        return {
          workload,
          initializationNs: values[0],
          updateNs: values[1],
          digest,
          exact: digest === expected.digest,
        };
      });
      return { kind, totalMs: performance.now() - start, cases };
    });
    return {
      status: "observed" as const,
      evidenceClass: "synthetic" as const,
      lane,
      compiler: version.stdout.split("\n")[0],
      runs,
      workloadDigest: sha256(fixture),
      sdk: "unqualified" as const,
      gpu: "unqualified" as const,
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
