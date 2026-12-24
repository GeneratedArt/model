import {
  compareImages,
  decodePng,
  encodePng,
  type Raster,
  SAME_PLATFORM,
} from "@generatedart/bench-visual";
import {
  code,
  type Infer,
  int,
  list,
  nullable,
  obj,
  oneOf,
} from "@generatedart/evaluation-protocol";
import { type Answer, answer, CAUSES, commit, type Render, type Task, VERDICTS } from "./tasks.ts";

/** What one participant handed in for one task. */
export const submission = obj({
  taskId: code,
  status: oneOf("completed", "not_run", "timeout", "error"),
  verdict: nullable(oneOf(...VERDICTS)),
  /** Every defect the participant asserts. Each one is checked. */
  claims: list(obj({ line: int(1, 60), cause: oneOf(...CAUSES) }), 0, 50),
  source: nullable(list({ check: checkLine }, 1, 60)),
});
export type Submission = Infer<typeof submission>;

function checkLine(value: unknown): string {
  if (typeof value !== "string" || value.length > 1000) throw new Error("expected a source line");
  return value;
}

export interface Grade {
  taskId: string;
  status: Submission["status"];
  verdictCorrect: boolean | null;
  located: boolean | null;
  causeCorrect: boolean | null;
  /** Asserted defects that are not there. Counted even when the right one is also named. */
  unsupported: number | null;
  /** The participant changed something the artist had reserved. */
  protectedChanged: number[] | null;
  /** Mechanical check of the fix. Not acceptance, which only people give. */
  fix: "matches" | "differs" | "not_needed" | "missing" | "needs_people" | "not_rendered";
}

const same = (a: Raster, b: Raster): boolean => {
  const result = compareImages(decodePng(encodePng(a)), decodePng(encodePng(b)), SAME_PLATFORM);
  return result.pixels?.status === "pass" && result.perceptual?.status === "pass";
};

export function grade(
  task: Task,
  key: Answer,
  handed: Submission,
  /** null when no isolated renderer is available. The fix then stays unchecked. */
  render: Render | null,
): Grade {
  answer.check(key, "/key");
  submission.check(handed, "/submission");
  if (key.taskId !== task.id || handed.taskId !== task.id) throw new Error("another task");
  if (commit(key) !== task.answerCommitment)
    throw new Error("the key does not match its commitment");
  if (handed.status !== "completed" || handed.verdict === null) {
    return {
      taskId: task.id,
      status: handed.status,
      verdictCorrect: null,
      located: null,
      causeCorrect: null,
      unsupported: null,
      protectedChanged: null,
      fix: "missing",
    };
  }
  const { claims, source } = handed;
  const located = claims.some((c) => key.lines.includes(c.line));
  const right = claims.filter((c) => c.cause === key.cause && key.lines.includes(c.line));
  // Compared by content, so inserting a line above does not count as a change.
  const kept = new Set(source ?? task.source);
  const protectedChanged = task.protectedLines.filter((n) => !kept.has(task.source[n - 1] ?? ""));

  let fix: Grade["fix"];
  const changed = source !== null && source.join("\n") !== task.source.join("\n");
  if (key.fixed === null) fix = changed ? "differs" : "not_needed";
  else if (!changed) fix = "missing";
  else if (task.language === "text") fix = "needs_people";
  // With no frame to compare, nothing was checked.
  else if (render === null || task.framesMs.length === 0) fix = "not_rendered";
  else {
    try {
      const got = render(source, task.framesMs);
      const want = render(key.fixed, task.framesMs);
      fix = want.every((w, i) => got[i] !== undefined && same(w, got[i])) ? "matches" : "differs";
    } catch {
      fix = "differs";
    }
  }
  return {
    taskId: task.id,
    status: "completed",
    verdictCorrect: handed.verdict === key.verdict,
    located: key.verdict === "defect" ? located : null,
    causeCorrect: key.verdict === "defect" ? right.length > 0 : null,
    unsupported: claims.length - right.length,
    protectedChanged,
    fix,
  };
}
