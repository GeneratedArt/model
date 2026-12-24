import { canonicalize } from "@generatedart/contracts";
import type { Evidence } from "./evidence.ts";

export type RefusalCode =
  "wrong_repository" | "signature_invalid" | "signature_not_checked" | "delivery_conflict";

export interface Admission {
  /** One entry per logical event, oldest first. The input order never matters. */
  accepted: Evidence[];
  refused: { id: string; code: RefusalCode }[];
  /** IDs of repeats folded into another entry. */
  duplicates: string[];
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Filters evidence before anything is inferred from it. A repeated delivery ID with the same content
 * is one event. The same ID with different content cannot be trusted either way, so all copies go.
 * A redelivery under a new ID with the same content and time is also one event.
 */
export function admit(
  repository: { id: number; fullName: string },
  evidence: readonly Evidence[],
): Admission {
  const refused: Admission["refused"] = [];
  const duplicates: string[] = [];
  const byId = Map.groupBy(evidence, (e) => `${e.channel}:${e.id}`);
  const accepted: Evidence[] = [];
  const logical = new Set<string>();
  const ordered = [...byId.values()].sort(([a], [b]) =>
    // Two channels can use one ID, so the content breaks the last tie.
    a && b
      ? compare(a.at, b.at) || compare(a.id, b.id) || compare(canonicalize(a), canonicalize(b))
      : 0,
  );
  for (const copies of ordered) {
    const [first] = copies;
    if (first === undefined) continue;
    const { id } = first;
    const sameName = first.repository.fullName.toLowerCase() === repository.fullName.toLowerCase();
    if (new Set(copies.map((c) => canonicalize(c))).size > 1) {
      refused.push({ id, code: "delivery_conflict" });
    } else if (first.signature === "invalid") {
      refused.push({ id, code: "signature_invalid" });
    } else if (first.signature === "not_checked") {
      refused.push({ id, code: "signature_not_checked" });
    } else if (first.repository.id !== repository.id || !sameName) {
      refused.push({ id, code: "wrong_repository" });
    } else {
      const key = canonicalize({ at: first.at, observation: first.observation });
      if (logical.has(key)) duplicates.push(id);
      else accepted.push(first);
      logical.add(key);
      duplicates.push(...copies.slice(1).map(() => id));
    }
  }
  return { accepted, refused, duplicates: duplicates.sort() };
}
