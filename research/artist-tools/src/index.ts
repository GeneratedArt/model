import { evidenceDigest } from "../../../evaluation/protocol/src/evidence.ts";

const workflows = ["manual", "code", "code-and-image"] as const;
type Workflow = (typeof workflows)[number];
const faults = [
  "colour-profile",
  "missing-asset",
  "timing-drift",
  "visual-ambiguity",
  "variable-motion",
] as const;
export const TASKS = faults.flatMap((fault) =>
  Array.from({ length: 4 }, (_, i) => ({
    id: `${fault}.${i + 1}`,
    fault,
    operatorOrder: workflows.map((_, n) => workflows[(i + n) % workflows.length]),
  })),
);

export interface Decision {
  task: string;
  workflow: Workflow;
  disposition: "accepted" | "unsupported" | "wrong-fix" | "vetoed";
  elapsedMs: number;
  costMicros: number | null;
  operator: string;
  reproducer: string | null;
}

export function summarizeArtistWorkflow(decisions: readonly Decision[], budgetMs: number) {
  if (
    !Number.isSafeInteger(budgetMs) ||
    budgetMs <= 0 ||
    decisions.length > TASKS.length * workflows.length
  )
    throw new Error("artist-budget");
  const indexed = new Map<string, Decision>();
  for (const decision of decisions) {
    const key = decision.task + "/" + decision.workflow;
    if (
      !TASKS.some(({ id }) => id === decision.task) ||
      !workflows.includes(decision.workflow) ||
      indexed.has(key) ||
      !Number.isSafeInteger(decision.elapsedMs) ||
      decision.elapsedMs < 0 ||
      decision.elapsedMs > budgetMs ||
      !["accepted", "unsupported", "wrong-fix", "vetoed"].includes(decision.disposition) ||
      (decision.costMicros !== null &&
        (!Number.isSafeInteger(decision.costMicros) || decision.costMicros < 0)) ||
      (decision.disposition === "accepted" &&
        (decision.reproducer === null || decision.reproducer === decision.operator))
    )
      throw new Error("invalid-artist-observation");
    indexed.set(key, decision);
  }
  const scores = workflows.map((workflow) => {
    const rows = decisions.filter((decision) => decision.workflow === workflow);
    const accepted = rows.filter(({ disposition }) => disposition === "accepted").length;
    const pricesKnown = rows.every(({ costMicros }) => costMicros !== null);
    return {
      workflow,
      accepted,
      missing: TASKS.length - rows.length,
      wrongFixes: rows.filter(({ disposition }) => disposition === "wrong-fix").length,
      unsupported: rows.filter(({ disposition }) => disposition === "unsupported").length,
      vetoes: rows.filter(({ disposition }) => disposition === "vetoed").length,
      costPerAccepted:
        accepted === 0 || !pricesKnown
          ? null
          : rows.reduce((sum, row) => sum + (row.costMicros ?? 0), 0) / accepted,
    };
  });
  const disagreements = TASKS.filter(
    ({ id }) =>
      new Set(
        workflows
          .map((workflow) => indexed.get(id + "/" + workflow)?.disposition)
          .filter((value) => value !== undefined),
      ).size > 1,
  ).length;
  return {
    evidenceClass: "synthetic",
    panelStatus: "pending",
    budgetMs,
    scores,
    disagreements,
    planDigest: evidenceDigest(TASKS),
    publicationAuthorized: false,
  } as const;
}
