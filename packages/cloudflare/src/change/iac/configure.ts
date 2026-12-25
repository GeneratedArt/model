import { isPlainObject } from "@generatedart/contracts";
import type { Context, ResourceRef } from "../../core/contracts/index.ts";
import { parseSource, type Value } from "./parse.ts";
import {
  type ConfigReview,
  ConfigReviewer,
  invalid,
  REVIEW_OPERATIONS,
  reviewRef,
} from "./review.ts";

/** What to ask the planner for. It has everything of a request but the baseline. */
export interface ConfigurationChange {
  readonly changeKind: "worker.configure";
  readonly target: ResourceRef;
  readonly desiredSpec: {
    readonly observability: boolean;
    readonly samplingRate: number;
    readonly logpush: boolean;
  };
  /** Names the review, so the digest of the plan depends on the file, the lockfile and policy. */
  readonly findingRef: string;
  readonly review: ConfigReview;
}

/**
 * Takes the log settings of a Worker from its registered file. They are the only part of the file
 * that one request can set exactly: code and bindings go up with a release, and routes, domains
 * and schedules are changes of their own.
 */
export class ConfigurationPlanner extends ConfigReviewer {
  change(context: Context, configRef: string): Promise<ConfigurationChange> {
    return this.run(context, REVIEW_OPERATIONS.change, async () => {
      const source = await this.source(configRef);
      return {
        target: source.worker,
        work: (basis) => {
          const text = this.text(source.digest);
          const review = this.review(context, source, text, basis);
          const [problem] = review.problems;
          if (problem !== undefined) throw invalid(`${problem.at}: ${problem.what}`);
          const desiredSpec = logSettings(parseSource(source.path, text), source.section);
          const { worker: target } = source;
          const findingRef = reviewRef(review);
          return { changeKind: "worker.configure", target, desiredSpec, findingRef, review };
        },
      };
    });
  }
}

/** Nothing is assumed: what the file leaves out could differ from what the Worker has. */
function logSettings(value: Value, section: string | null): ConfigurationChange["desiredSpec"] {
  // The review has checked that both are tables.
  const top = value as Record<string, Value>;
  const own = section === null ? top : (top["env"] as Record<string, typeof top>)[section];
  const logs = own?.["observability"] ?? top["observability"];
  const logpush = own?.["logpush"] ?? top["logpush"];
  const {
    enabled,
    head_sampling_rate: rate,
    ...others
  } = isPlainObject(logs) ? (logs as Record<string, Value>) : {};
  if (Object.keys(others).length > 0) {
    throw invalid("/observability: it has settings that this change does not know");
  }
  if (typeof enabled !== "boolean" || typeof logpush !== "boolean" || typeof rate !== "number") {
    throw invalid("the file has to set observability.enabled, its head_sampling_rate and logpush");
  }
  if (rate < 0 || rate > 1) throw invalid("/observability/head_sampling_rate: not from 0 to 1");
  return { observability: enabled, samplingRate: rate, logpush };
}
