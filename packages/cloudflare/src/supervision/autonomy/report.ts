import { checkChain } from "../workflow/index.ts";
import { AUTONOMY_LOG, type AutonomyEvent } from "./controller.ts";

const DAY = 86_400_000;

/** A person's judgement of a proposal, given without the controller's help. */
export interface Label {
  readonly proposalId: string;
  readonly correct: boolean;
}

export interface ShadowReport {
  readonly evidenceClass: "synthetic" | "observed";
  /**
   * Whole days with a complete look at least every `gapMs`. A look is complete if every rule had
   * a usable reading. After a longer time without one, the count starts again.
   */
  readonly unbrokenDays: number;
  readonly looks: number;
  /** Looks in which at least one rule had no usable reading. */
  readonly incompleteLooks: number;
  readonly unknownReadings: number;
  readonly proposals: number;
  readonly correct: number;
  readonly wrong: number;
  /** Proposals that nobody judged. They count as neither. */
  readonly unlabelled: number;
  readonly stops: Readonly<Record<string, number>>;
  readonly restores: number;
}

/**
 * Counts for a scorecard. It is none, and it opens no gate. It reads the whole log of one
 * project and refuses one with a gap or an edit. A cut at the end shows only as fewer looks.
 */
export function shadowReport(
  projectKey: string,
  events: readonly AutonomyEvent[],
  labels: readonly Label[],
  gapMs: number,
): ShadowReport {
  checkChain(AUTONOMY_LOG, events, projectKey);
  const judged = new Map(labels.map((l) => [l.proposalId, l.correct]));
  const stops: Record<string, number> = {};
  let [looks, unknownReadings, proposals, correct, wrong, restores] = [0, 0, 0, 0, 0, 0];
  let since: number | null = null;
  let last = 0;
  let incompleteLooks = 0;
  // One made-up event makes the whole report synthetic, and so does an empty log.
  const real = events.length > 0 && events.every((e) => e.evidenceClass === "observed");
  for (const { happened: h, at } of events) {
    const time = Date.parse(at);
    if (h.kind === "looked") {
      looks++;
      unknownReadings += h.unknown;
      // A source that says nothing was not watched.
      if (h.unknown > 0 || h.decided === 0) {
        incompleteLooks++;
        continue;
      }
      if (since === null || time - last > gapMs) since = time;
      last = time;
    } else if (h.kind === "proposed") {
      proposals++;
      const verdict = judged.get(h.proposal.id);
      if (verdict === true) correct++;
      else if (verdict === false) wrong++;
    } else if (h.kind === "stopped") stops[h.reason] = (stops[h.reason] ?? 0) + 1;
    else if (h.kind === "restored") restores++;
  }
  return {
    evidenceClass: real ? "observed" : "synthetic",
    unbrokenDays: since === null ? 0 : Math.floor((last - since) / DAY),
    ...{ looks, incompleteLooks, unknownReadings, proposals, correct, wrong },
    ...{ unlabelled: proposals - correct - wrong, stops, restores },
  };
}
