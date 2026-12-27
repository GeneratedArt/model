import { ConnectorError } from "../../core/contracts/index.ts";
import { type Measurement, measure } from "./suite.ts";

/** One labelled configuration. `rules` are the weaknesses that are really in it, or none. */
export interface Labelled {
  readonly id: string;
  readonly rules: readonly string[];
}
/** What a detector said about it. Null rules mean that it did not finish. */
export interface Detected {
  readonly id: string;
  readonly rules: readonly string[] | null;
}

export interface DetectionScore {
  readonly recall: Measurement;
  readonly falsePositives: Measurement;
  readonly byRule: ReadonlyMap<string, { present: number; found: number; false: number }>;
}

/**
 * Recall counts weaknesses, not cases, so that finding one of three in a case is a third. False
 * positives count cases with at least one finding that is not there, out of all cases.
 */
export function scoreDetections(
  labels: readonly Labelled[],
  results: readonly Detected[],
): DetectionScore {
  const invalid = (reason: string) => new ConnectorError("invalid_request", reason);
  const truth = new Map(labels.map((label) => [label.id, new Set(label.rules)]));
  if (truth.size !== labels.length) throw invalid("a label appears twice");
  if (labels.some(({ rules }) => new Set(rules).size !== rules.length))
    throw invalid("a label names a rule twice");
  const said = new Map(results.map((result) => [result.id, result.rules]));
  if (said.size !== results.length) throw invalid("a case has two results");
  if ([...said.keys()].some((id) => !truth.has(id))) throw invalid("a result has no label");

  const byRule = new Map<string, { present: number; found: number; false: number }>();
  const of = (rule: string) => {
    const known = byRule.get(rule) ?? { present: 0, found: 0, false: 0 };
    byRule.set(rule, known);
    return known;
  };
  let [present, found, unknown, noisy, unfinished] = [0, 0, 0, 0, 0];
  for (const [id, rules] of truth) {
    const answer = said.get(id) ?? null;
    present += rules.size;
    for (const rule of rules) of(rule).present++;
    if (answer === null) {
      unknown += rules.size;
      unfinished++;
      continue;
    }
    const claimed = new Set(answer);
    let isNoisy = false;
    for (const rule of claimed) {
      if (rules.has(rule)) {
        found++;
        of(rule).found++;
      } else {
        isNoisy = true;
        of(rule).false++;
      }
    }
    if (isNoisy) noisy++;
  }
  return {
    recall: measure("recall", found, present, unknown),
    falsePositives: measure("false_positives", noisy, labels.length, unfinished),
    byRule,
  };
}
