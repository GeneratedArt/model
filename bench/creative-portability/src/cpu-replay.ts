import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { compareRasters, rasterDigest } from "../../../packages/artwork-manifest/src/index.ts";
import { sha256 } from "../../../packages/contracts/src/index.ts";
import { rasterReference } from "../../../packages/visual-program/src/reference.ts";
import { type VisualProgram } from "../../../packages/visual-program/src/program.ts";
import { compareTraces, portPlan, referenceTrace, type Sample, type Trace } from "./port.ts";

type Lane = "python" | "java";
export interface CpuFixture {
  readonly id: string;
  readonly graph: VisualProgram;
  readonly samples: readonly Sample[];
}

const tools = {
  python: ["python3", "-I", "-B", "portable_probe.py"],
  java: ["java", "PortableKernel.java"],
} as const;
const source = new URL("../../../labs/processing-targets/src/", import.meta.url);
const MAX_CASES = 12;

function fixtureInput(fixtures: readonly CpuFixture[]) {
  if (fixtures.length < 1 || fixtures.length > MAX_CASES)
    throw new Error("invalid_portability_cohort");
  const rows = [String(fixtures.length)];
  let cost = 0;
  for (const { graph, samples } of fixtures) {
    const planned = portPlan(graph, "processing");
    if (planned.status !== "planned" || samples.length < 1 || samples.length > 8)
      throw new Error("unsupported_cpu_fixture");
    const { program, estimate } = planned;
    cost += estimate.work * samples.length;
    if (cost > 250_000) throw new Error("portability_cohort_budget");
    const indices = new Map(program.nodes.map(({ id }, index) => [id, index]));
    const controls = new Map(program.controls.map(({ name, value }) => [name, value]));
    rows.push(
      [
        program.width,
        program.height,
        program.frames,
        program.seed,
        program.nodes.length,
        indices.get(program.output),
        samples.length,
      ].join(" "),
    );
    for (const { op, stream, inputs, args } of program.nodes) {
      rows.push(
        [
          op,
          stream ?? "-",
          inputs.length,
          ...inputs.map((input) => indices.get(input)),
          args.length,
          ...args.map((arg) => (typeof arg === "number" ? arg : controls.get(arg.control))),
        ].join(" "),
      );
    }
    for (const {
      frame,
      pointer: { x, y },
    } of samples)
      rows.push([frame, x, y].join(" "));
  }
  return rows.join("\n") + "\n";
}

function rasterizeMarks(graph: VisualProgram, marks: Trace["observations"][number]["marks"]) {
  const { width, height } = graph;
  const rgb = (colour: string) => {
    const n = Number.parseInt(colour.slice(1), 16);
    return [n >>> 16, (n >>> 8) & 255, n & 255] as const;
  };
  const ground = [...rgb(graph.background), 255];
  const palette = graph.palette.map(rgb);
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) rgba.set(ground, i);
  for (const { x, y, radius, alpha, ink } of marks) {
    const paint = palette[ink];
    if (!paint) throw new Error("invalid_probe_ink");
    if (radius <= 0 || radius > 1024 || alpha < 0 || alpha > 1)
      throw new Error("invalid_probe_mark");
    const bottom = Math.min(height - 1, Math.floor(y + radius - 0.5));
    for (let row = Math.max(0, Math.ceil(y - radius - 0.5)); row <= bottom; row++) {
      const span = Math.sqrt(Math.max(0, radius ** 2 - (row + 0.5 - y) ** 2));
      const limit = Math.min(width - 1, Math.floor(x + span - 0.5));
      for (let col = Math.max(0, Math.ceil(x - span - 0.5)); col <= limit; col++) {
        const offset = (row * width + col) * 4;
        paint.forEach((value, i) => {
          rgba[offset + i] = Math.round(value * alpha + (rgba[offset + i] ?? 0) * (1 - alpha));
        });
      }
    }
  }
  return rgba;
}

/** Invoke the fixed repository numerical probes. Only graph data enters stdin. No sketch runs. */
export function replayCpuFixtures(fixtures: readonly CpuFixture[], lane: Lane) {
  const input = fixtureInput(fixtures);
  const [tool, ...arguments_] = tools[lane];
  const file = arguments_.pop();
  if (!file) throw new Error("missing_fixture_driver");
  if (lane === "java") {
    const modules = spawnSync(tool, ["--list-modules"], { encoding: "utf8", timeout: 5000 });
    if (modules.status === 0 && !/^jdk\.compiler@/mu.test(modules.stdout))
      return { status: "unavailable" as const, reason: "java_compiler_unavailable", lane };
  }
  const result = spawnSync(tool, [...arguments_, fileURLToPath(new URL(file, source))], {
    input,
    encoding: "utf8",
    timeout: 20000,
    maxBuffer: 3_000_000,
  });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT")
    return { status: "unavailable" as const, reason: "cpu_tool_missing", lane };
  if (result.status !== 0) return { status: "blocked" as const, reason: "cpu_tool_failed", lane };
  const cases = compareCpuRows(fixtures, result.stdout);
  return {
    status: "observed" as const,
    evidenceClass: "synthetic" as const,
    lane,
    inputDigest: sha256(input),
    cases,
    fullHost: "unqualified" as const,
  };
}

/** Shared independent geometry and raster comparisons for portable numerical replays. */
export function compareCpuRows(fixtures: readonly CpuFixture[], output: string) {
  const expected = fixtures.map(({ graph, samples }) => referenceTrace(graph, samples));
  const lines = output.trim().split("\n");
  let cursor = 0;
  const cases = fixtures.map(({ id, graph }, caseIndex) => {
    const trace = expected[caseIndex];
    if (!trace) throw new Error("missing_fixture");
    const observations: Trace["observations"] = trace.observations.map(
      ({ frame, pointer, marks }) => {
        const row = lines[cursor++]?.trim().split(/\s+/u).map(Number);
        if (
          !row ||
          row[0] !== frame ||
          row[1] !== marks.length ||
          row.length !== 2 + 6 * marks.length ||
          !row.every(Number.isFinite)
        )
          throw new Error("invalid_probe_row");
        return {
          frame,
          pointer,
          marks: marks.map((_, i) => {
            const [x = NaN, y = NaN, z = NaN, radius = NaN, ink = NaN, alpha = NaN] = row.slice(
              2 + 6 * i,
              8 + 6 * i,
            );
            return { x, y, z, radius, ink, alpha };
          }),
        };
      },
    );
    const verdict = compareTraces(trace, { ...trace, observations });
    const raster = observations.map(({ frame, pointer, marks }) => {
      const rgba = rasterizeMarks(graph, marks);
      return {
        frame,
        digest: rasterDigest(graph.width, graph.height, rgba),
        ...compareRasters(rasterReference(graph, frame, pointer).rgba, rgba, 1),
      };
    });
    return {
      id,
      graph: trace.graph,
      verdict,
      raster,
      matches:
        verdict.status === "matches" &&
        raster.every(({ changedPixelRatio }) => changedPixelRatio <= 0.001),
    };
  });
  if (cursor !== lines.length) throw new Error("unexpected_probe_rows");
  return cases;
}
