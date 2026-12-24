import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { encodePng, type Raster } from "@generatedart/bench-visual";
import { structuredDigest } from "@generatedart/contracts";
import {
  code,
  digest,
  documentKind,
  type Infer,
  int,
  list,
  nullable,
  obj,
  oneOf,
  str,
  unique,
} from "@generatedart/evaluation-protocol";
import { type Arm, preregistrationDigest } from "./preregistration.ts";

export const KINDS = [
  "rendering",
  "shader",
  "missing_asset",
  "color",
  "timing",
  "documentation",
  "handoff",
] as const;
export const VERDICTS = ["defect", "no_defect", "ask_the_artist"] as const;
export const CAUSES = [
  "wrong_geometry",
  "wrong_order",
  "wrong_blending",
  "wrong_math",
  "missing_asset",
  "wrong_color_profile",
  "wrong_color",
  "timing_drift",
  "broken_loop",
  "not_reproducible",
  "wrong_statement",
  "missing_information",
] as const;

const line = str(/^[\x20-\x7e]{0,160}$/, "one printable line");
const text = str(/^[\x20-\x7e]{1,600}$/, "printable text");

export const task = obj({
  id: code,
  kind: oneOf(...KINDS),
  /** `pixel` source defines pixel(x, y, t). `text` is a document that ships with the work. */
  language: oneOf("pixel", "text"),
  /** What the artist wants, in the artist's voice. Synthetic. */
  brief: text,
  source: list(line, 1, 60),
  /** Lines the artist does not allow anyone to change. Counted from 1. */
  protectedLines: list(int(1, 60), 0, 60),
  /** Times to render, in milliseconds. Empty for a document. */
  framesMs: list(int(0, 600_000), 0, 10),
  answerCommitment: digest,
});
export type Task = Infer<typeof task>;

const taskSet = obj({
  schema: oneOf("ArtistToolsTasks"),
  version: oneOf(1),
  evidenceClass: oneOf("synthetic"),
  preregistrationDigest: digest,
  tasks: list(task, 20, 200),
  digest,
});
export type TaskSet = Infer<typeof taskSet>;
export const TaskSetKind = documentKind<TaskSet>("artist-tools-tasks/v1", taskSet, (value) => {
  unique(value.tasks, (t) => t.id, "/tasks");
  unique(value.tasks, (t) => t.answerCommitment, "/tasks");
});

export function parseTasks(value: unknown): TaskSet {
  const set = TaskSetKind.parse(value);
  if (set.preregistrationDigest !== preregistrationDigest) {
    throw new Error("the study plan changed after the tasks were frozen");
  }
  return set;
}

export function loadTasks(): TaskSet {
  const path = new URL("../tasks/tasks.v1.json", import.meta.url);
  return parseTasks(JSON.parse(readFileSync(path, "utf8")));
}

export const answer = obj({
  taskId: code,
  salt: str(/^[0-9a-f]{64}$/, "a salt"),
  canary: str(/^canary-[0-9a-f]{32}$/, "a canary"),
  verdict: oneOf(...VERDICTS),
  /** null unless there is a defect. */
  cause: nullable(oneOf(...CAUSES)),
  lines: list(int(1, 60), 0, 10),
  /** One correct version. Another that renders the same is just as good. */
  fixed: nullable(list(line, 1, 60)),
});
export type Answer = Infer<typeof answer>;
export const commit = (a: Answer) =>
  structuredDigest("artist-tools-answer/v1", answer.check(a, ""));

export const SIZE = 48;

export type Render = (source: string[], framesMs: number[]) => Raster[];

/**
 * Renders a task's own source. `node:vm` is not a security boundary, so a changed source from a
 * participant or a model must be rendered by an isolated runner that has this same signature.
 */
export const renderTrusted: Render = (source, framesMs) => {
  if (framesMs.length === 0) return [];
  const context = createContext(Object.create(null) as object, {
    codeGeneration: { strings: false, wasm: false },
  });
  const program = `${source.join("\n")}
;(t) => { const out = []; for (let y = 0; y < ${SIZE}; y++) for (let x = 0; x < ${SIZE}; x++) out.push(...pixel(x, y, t)); return out; }`;
  const draw = runInContext(program, context, { timeout: 5000 }) as (t: number) => number[];
  return framesMs.map((t) => ({
    width: SIZE,
    height: SIZE,
    data: Uint8Array.from(draw(t), (v) => Math.max(0, Math.min(255, Math.round(v)))),
  }));
};

/** Exactly what an arm receives. `kind` is left out, because it hints at the answer. */
export function participantView(value: Task, arm: Arm) {
  const { id, language, brief, source, protectedLines, framesMs } = value;
  return {
    id,
    language,
    brief,
    source,
    protectedLines,
    /** null means the arm gets no images. An empty list means the task has none. */
    frames:
      arm === "code_only"
        ? null
        : renderTrusted(source, framesMs).map((image, i) => ({
            atMs: framesMs[i] ?? 0,
            png: encodePng(image),
          })),
  };
}
