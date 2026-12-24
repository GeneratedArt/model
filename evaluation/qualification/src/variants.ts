import type { GateReport } from "@generatedart/evaluation-protocol";
import type { VARIANTS } from "./run.ts";

type Variant = (typeof VARIANTS)[number];

export interface VariantComparison {
  status: "compared" | "not_comparable";
  reasons: string[];
  accepted: Partial<Record<Variant, number>>;
  /** Paired on the same items: how often only one of the two was accepted. */
  pairs: { a: Variant; b: Variant; onlyA: number; onlyB: number; pValue: number }[];
  /** Choosing a variant on a cohort uses it up. Qualify the choice on a fresh one. */
  cohortSpent: true;
}

/** Exact two-sided sign test on the items where the two disagree. */
export function signTest(a: number, b: number): number {
  const n = a + b;
  let term = 0.5 ** n;
  let tail = 0;
  for (let k = 0; k <= Math.min(a, b); k++) {
    tail += term;
    term = (term * (n - k)) / (k + 1);
  }
  return Math.min(1, 2 * tail);
}

export function compareVariants(reports: Partial<Record<Variant, GateReport>>): VariantComparison {
  const entries = Object.entries(reports) as [Variant, GateReport][];
  const reasons = new Set<string>();
  if (entries.length < 2) reasons.add("needs_two_variants");
  if (new Set(entries.map(([, r]) => `${r.cohortDigest} ${r.policyDigest}`)).size > 1) {
    reasons.add("cohort_or_budget_differs");
  }
  for (const [, r] of entries) {
    if (r.disposition === "invalid" || r.disposition === "incomplete") {
      reasons.add(`variant_${r.disposition}`);
    }
  }
  const pairs: VariantComparison["pairs"] = [];
  if (reasons.size === 0) {
    entries.forEach(([a, ra], i) => {
      for (const [b, rb] of entries.slice(i + 1)) {
        const won = (r: GateReport) =>
          new Set(r.items.filter((x) => x.state === "accepted").map((x) => x.itemId));
        const [wa, wb] = [won(ra), won(rb)];
        const onlyA = [...wa].filter((id) => !wb.has(id)).length;
        const onlyB = [...wb].filter((id) => !wa.has(id)).length;
        pairs.push({ a, b, onlyA, onlyB, pValue: signTest(onlyA, onlyB) });
      }
    });
  }
  return {
    status: reasons.size === 0 ? "compared" : "not_comparable",
    reasons: [...reasons],
    accepted: Object.fromEntries(entries.map(([v, r]) => [v, r.accepted])),
    pairs,
    cohortSpent: true,
  };
}
