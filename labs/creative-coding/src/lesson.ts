import { rasterDigest } from "../../../packages/artwork-manifest/src/digests.ts";
import { applyEdit } from "../../../packages/visual-program/src/edit.ts";
import {
  inspectProgram,
  programDigest,
  type VisualProgram,
} from "../../../packages/visual-program/src/program.ts";
import {
  changedBounds,
  finiteGeometry,
  frameGeometry,
  rasterReference,
} from "../../../packages/visual-program/src/reference.ts";
import { STUDIES, studyProgram } from "./studies.ts";

type Study = (typeof STUDIES)[number];
const pointer = { x: 0.77, y: 0.27 };
const dynamic = new Set(["rain-currents", "cellular-garden", "paper-echo"]);

/** Concrete mistakes for the twelve lessons. These graphs remain data, including the invalid ones. */
export function makeStudyFault(study: Study): VisualProgram {
  const program = studyProgram(study);
  if (study.id === "rain-currents" || study.id === "cellular-garden")
    return { ...program, frames: 1 };
  if (study.id === "seeded-islands")
    return {
      ...program,
      nodes: program.nodes.map((node) =>
        node.op === "scatter" ? { ...node, stream: null } : node,
      ),
    };
  if (study.id === "packed-lanterns" || study.id === "lagoon-contours")
    return {
      ...program,
      nodes: program.nodes.map((node) =>
        node.op === "transform"
          ? { ...node, args: study.id === "packed-lanterns" ? [0, 0, 0.1, 0] : [255, 255, 1, 0] }
          : node,
      ),
    };
  const faults: Readonly<Record<string, readonly [control: string, value: number]>> = {
    "breathing-tiles": ["spacing", 0],
    "ink-grammar": ["depth", 8],
    "nested-blooms": ["contraction", 1],
    "warped-ridges": ["displacement", -1],
    "strange-harbour": ["folding", 3],
    "paper-echo": ["decay", 1],
    "gesture-thread": ["gain", 0],
  };
  const fault = faults[study.id];
  if (fault === undefined) throw new Error("study_fault_missing");
  return {
    ...program,
    controls: program.controls.map((control) =>
      control.name === fault[0]
        ? { ...control, value: fault[1], ...(study.id === "gesture-thread" ? { minimum: 0 } : {}) }
        : control,
    ),
  };
}

export function observeStudy(study: Study, input: VisualProgram) {
  let program;
  try {
    program = inspectProgram(input).program;
  } catch {
    return { status: "refused" as const, reason: "invalid_study_graph" };
  }
  const frame = Math.min(15, program.frames - 1);
  const raster = rasterReference(program, frame, pointer);
  const bounds = changedBounds(
    raster.rgba,
    rasterReference(program, frame, pointer).rgba,
    program.width,
    program.height,
  );
  const size = program.width * program.height;
  const first = rasterReference(program, 0, pointer);
  const bg = Number.parseInt(program.background.slice(1), 16);
  const visible = raster.rgba.some((value, index) => {
    if (index % 4 === 3) return false;
    return value !== ((bg >>> (16 - 8 * (index % 4))) & 255);
  });
  const checks = {
    replay: bounds === null && raster.rgba.length === size * 4,
    visible,
    finite: raster.marks.length > 0 && finiteGeometry(raster.marks),
    invariant: false,
  };
  const value = (name: string) =>
    program.controls.find((control) => control.name === name)?.value ?? NaN;
  const count = raster.marks.length;
  switch (study.id) {
    case "breathing-tiles":
      checks.invariant =
        count ===
        Math.ceil(program.width / value("spacing") - 0.5) *
          Math.ceil(program.height / value("spacing") - 0.5);
      break;
    case "ink-grammar":
      checks.invariant = count === 2 * (2 ** value("depth") - 1);
      break;
    case "nested-blooms":
      checks.invariant = count === (3 ** (value("depth") + 1) - 1) / 2;
      break;
    case "seeded-islands": {
      const earlier = frameGeometry({ ...program, seed: (program.seed + 1) >>> 0 }, frame).marks;
      checks.invariant =
        count === value("population") &&
        raster.marks.some(({ x, y }, index) => {
          const point = earlier[index];
          return point === undefined || x !== point.x || y !== point.y;
        });
      break;
    }
    case "rain-currents":
      checks.invariant = count === value("tracers") * value("steps");
      break;
    case "warped-ridges": {
      const { layers } = frameGeometry(program, frame);
      const unwarped = layers.get("layer-0");
      const warped = layers.get("layer-1");
      checks.invariant =
        unwarped?.length === warped?.length &&
        (warped?.some(({ x, y }, index) => {
          const point = unwarped?.[index];
          return point !== undefined && (x !== point.x || y !== point.y);
        }) ??
          false);
      break;
    }
    case "packed-lanterns":
      checks.invariant =
        count <= value("population") &&
        raster.marks.every((one, i) =>
          raster.marks
            .slice(i + 1)
            .every(
              (other) =>
                Math.hypot(one.x - other.x, one.y - other.y) >=
                one.radius + other.radius + value("gap") - 1e-8,
            ),
        );
      break;
    case "cellular-garden":
      checks.invariant = count <= value("side") ** 2;
      break;
    case "strange-harbour":
      checks.invariant = count === value("samples");
      break;
    case "lagoon-contours": {
      const offset =
        (Math.floor(program.height / 2) * program.width + Math.floor(program.width / 2)) * 4;
      checks.invariant =
        raster.rgba[offset] === bg >>> 16 &&
        raster.rgba[offset + 1] === ((bg >>> 8) & 255) &&
        raster.rgba[offset + 2] === (bg & 255);
      break;
    }
    case "paper-echo":
      checks.invariant =
        count === 21 * (1 + value("echoes")) &&
        raster.marks.slice(0, -21).every(({ alpha }) => alpha < 0.88) &&
        raster.marks.slice(-21).every(({ alpha }) => alpha === 0.88);
      break;
    case "gesture-thread": {
      const centred = frameGeometry(program, frame).marks;
      checks.invariant =
        value("gain") > 0 &&
        count === value("samples") &&
        raster.marks.every(({ x }, index) => {
          const point = centred[index];
          return (
            point !== undefined &&
            Math.abs(x - point.x - (pointer.x - 0.5) * program.width * value("gain")) < 1e-8
          );
        });
      break;
    }
    default:
      throw new Error("unknown_study");
  }
  const digest = rasterDigest(raster.width, raster.height, raster.rgba);
  const moving = digest !== rasterDigest(first.width, first.height, first.rgba);
  return {
    status: "observed" as const,
    checks,
    motionMatches: moving === dynamic.has(study.id),
    rasterDigest: digest,
    markCount: count,
  };
}

/** Work through the neutral graph, one control at a time, and compare with its deliberate fault. */
export function describeStudy(study: Study) {
  const program = studyProgram(study);
  const base = programDigest(program);
  const neutral = rasterReference(program, 15, pointer);
  const controls = program.controls.map((control) => {
    const changed = applyEdit(program, {
      base,
      changes: [{ control: control.name, from: control.value, to: control.maximum }],
    });
    const output = rasterReference(changed.program, 15, pointer);
    return {
      ...control,
      affected: changed.affected,
      preview: {
        value: control.maximum,
        changedBounds: changedBounds(neutral.rgba, output.rgba, program.width, program.height),
        rgbaDigest: rasterDigest(output.width, output.height, output.rgba),
        undoRestored: applyEdit(changed.program, changed.inverse).digest === base,
      },
    };
  });
  return {
    version: 1,
    evidenceClass: "synthetic",
    study: study.id,
    intention: study.intention,
    trace: study.trace,
    seed: program.seed,
    frame: 15,
    pointer,
    graph: base,
    operations: program.nodes.map(({ id, op, inputs }) => ({ id, op, inputs })),
    controls,
    neutral: observeStudy(study, program),
    deliberateFault: observeStudy(study, makeStudyFault(study)),
    alternative: study.alternative ?? null,
    artistReview: "pending",
  };
}
