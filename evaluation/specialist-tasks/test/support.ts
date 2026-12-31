import { type Attempt, type Case, type Context } from "../src/index.ts";

export const REVISION = "84bdcb243e095a9819dd40fba02459227e1e6b96";
export const context: Context = {
  revision: REVISION,
  maxAttempts: 3,
  maxMillis: 10000,
  maxBytes: 10000000,
  artifact: () => null,
};
/** Oracle control for evaluator tests only, never a baseline competing in qualification. */
export function fixtureAnswer(item: Case): Attempt {
  const values: Record<string, unknown> = {};
  if (item.expected === "answer")
    for (const stage of item.stages)
      for (const check of stage.checks)
        if (check.kind === "equals" || check.kind === "near") values[check.key] = check.expected;
  return {
    revision: REVISION,
    version: item.version,
    seed: item.seed,
    state: item.expected === "answer" ? "answered" : "refused",
    values,
    elapsedMs: 16,
    peakBytes: 1000,
    costMicros: null,
  };
}
