import type { AutonomyEvent } from "./controller.ts";

const DAY = 86_400_000;

/** A person's judgement of a proposal, given without the controller's help. */
export interface Label {
  readonly proposalId: string;
  readonly correct: boolean;
}

export interface ShadowReport {
  readonly evidenceClass: "synthetic" | "observed";
  /** Whole days from the first event with a look at least every `gapMs`. A gap starts again. */
  readonly unbrokenDays: number;
  readonly looks: number;
  readonly unknownReadings: number;
  readonly proposals: number;
  readonly correct: number;
  readonly wrong: number;
  /** Proposals that nobody judged. They count as neither. */
  readonly unlabelled: number;
  readonly stops: Readonly<Record<string, number>>;
  readonly restores: number;
}

/** Counts for a scorecard. It is none, and it opens no gate. */
export function shadowReport(
  events: readonly AutonomyEvent[],
  labels: readonly Label[],
  evidenceClass: ShadowReport["evidenceClass"],
  gapMs: number,
): ShadowReport {
  const judged = new Map(labels.map((l) => [l.proposalId, l.correct]));
  const stops: Record<string, number> = {};
  let [looks, unknownReadings, proposals, correct, wrong, restores] = [0, 0, 0, 0, 0, 0];
  let since: number | null = null;
  let last = 0;
  for (const { happened: h, at } of events) {
    const time = Date.parse(at);
    if (h.kind === "looked") {
      looks++;
      unknownReadings += h.unknown;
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
    ...{ evidenceClass, unbrokenDays: since === null ? 0 : Math.floor((last - since) / DAY) },
    ...{ looks, unknownReadings, proposals, correct, wrong },
    ...{ unlabelled: proposals - correct - wrong, stops, restores },
  };
}
