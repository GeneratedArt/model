import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { sha256 } from "../../../packages/contracts/src/index.ts";
import { DESKTOP_VERSION, emitDesktop } from "../../../labs/processing-targets/src/emit.ts";
import { PORT_FIXTURES, REPLAY } from "../test/fixtures.ts";
import { compareCpuRows } from "./cpu-replay.ts";

// This command accepts no arbitrary projects. Only repository fixtures enter either compiler.
if (process.argv.length !== 2) throw new Error("fixed_desktop_cohort_only");

const fields = ["x", "y", "z", "radius", "ink", "alpha"];
function probe(numericalBody: string, py: boolean) {
  const samples = REPLAY.map(({ frame, pointer }) => `${frame}, ${pointer.x}, ${pointer.y}`);
  if (py) {
    return `import math\n${numericalBody}
for frame, px, py in [${samples.map((sample) => `(${sample})`).join(", ")}]:
    marks = evaluate(frame, px, py)
    print(frame, len(marks), *(p[key] for p in marks for key in ${JSON.stringify(fields)}))
`;
  }
  return `import java.util.ArrayList;
class NumericalProbe {
${numericalBody}
  void sample(int frame, double px, double py) {
    var marks = evaluate(frame, px, py);
    var row = new StringBuilder().append(frame).append(' ').append(marks.size());
    for (var point : marks) row${fields.map((field) => `.append(' ').append(point.${field})`).join("")};
    System.out.println(row);
  }
  public static void main(String[] args) {
    var sketch = new NumericalProbe();
    ${samples.map((sample) => `sketch.sample(${sample});`).join("\n    ")}
  }
}
`;
}

const scratch = mkdtempSync(join(tmpdir(), "generatedart-desktop-"));
try {
  const env = {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    LANG: "C",
    HOME: scratch,
    TMPDIR: scratch,
  };
  const profiles = (["py5", "processing"] as const).map((profile) => {
    const py = profile === "py5";
    const tool = py ? "python3" : "java";
    const filename = py ? "probe.py" : "NumericalProbe.java";
    const runtime = spawnSync(tool, ["--version"], {
      cwd: scratch,
      env,
      encoding: "utf8",
      timeout: 5000,
    });
    if ((runtime.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT")
      return { status: "unavailable", profile, reason: "tool_missing" };
    if (runtime.status !== 0) return { status: "failed", profile, reason: "version_probe_failed" };
    const cases = Object.entries(PORT_FIXTURES).map(([id, graph]) => {
      const project = emitDesktop(graph, profile, DESKTOP_VERSION[profile]);
      if (project.status !== "generated") throw new Error("desktop_fixture_not_generated");
      const source = probe(project.numericalBody, py);
      writeFileSync(join(scratch, filename), source, { mode: 0o600 });
      const start = performance.now();
      const run = spawnSync(tool, [...(py ? ["-I", "-B"] : ["-Xmx128m"]), filename], {
        cwd: scratch,
        env,
        encoding: "utf8",
        timeout: 15000,
        maxBuffer: 1_000_000,
      });
      const elapsedMs = performance.now() - start;
      const evidence = { id, elapsedMs, emittedSource: project.digest, probe: sha256(source) };
      if (run.status !== 0)
        return {
          ...evidence,
          status: "failed",
          diagnostic: (run.error?.message ?? run.stderr).slice(0, 1000),
        };
      const [comparison] = compareCpuRows([{ id, graph, samples: REPLAY }], run.stdout);
      return { ...evidence, status: comparison?.matches ? "matched" : "drift", comparison };
    });
    return {
      status: cases.every(({ status }) => status === "matched") ? "matched" : "failed",
      profile,
      runtime: runtime.stdout.split("\n")[0],
      cases,
      fullGraphicsHost: "unqualified",
    };
  });
  console.log(JSON.stringify({ version: 1, evidenceClass: "synthetic", profiles }, null, 2));
  if (profiles.some(({ status }) => status !== "matched")) process.exitCode = 1;
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
