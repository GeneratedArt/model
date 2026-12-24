import {
  digest,
  type Infer,
  list,
  obj,
  oneOf,
  principal,
  timestamp,
} from "@generatedart/evaluation-protocol";
import { certificateDigest, type Registry } from "./registry.ts";

/** An independent person's examination of the object itself, for one exact certificate version. */
export const examination = obj({
  certificateDigest: digest,
  examiner: principal,
  examinedAt: timestamp,
  /** What was compared with the record. A scan of the locator is not an examination. */
  features: list(oneOf("paper", "dimensions", "signature", "print_method", "image"), 0, 5),
  matches: oneOf(true, false),
});
export type Examination = Infer<typeof examination>;

/** Three separate questions. An answer to one never answers another. */
export interface Verification {
  record: "unknown_locator" | "active" | "superseded_locator" | "replaced" | "revoked";
  object: "not_established" | "consistent_with_record" | "conflicts_with_record";
  digitalOwnership: "not_assessed";
  custody: "not_assessed";
  reasons: string[];
}

export function verify(
  registry: Registry,
  scanned: string,
  examinations: Examination[],
  /** People with an interest in the answer: seller, holder, printer. */
  interested: string[],
): Verification {
  const result: Verification = {
    record: "unknown_locator",
    object: "not_established",
    digitalOwnership: "not_assessed",
    custody: "not_assessed",
    reasons: [],
  };
  const hit = registry.resolve(scanned);
  if (hit === null) return { ...result, reasons: ["locator_unknown"] };
  const latest = registry.history.findLast((c) => c.id === hit.found.id) ?? hit.found;
  result.record =
    latest.status !== "active" ? latest.status : hit.current ? "active" : "superseded_locator";
  if (result.record !== "active") return { ...result, reasons: [`record_${result.record}`] };
  const expected = certificateDigest(latest);
  const usable = examinations
    .map((e, i) => examination.check(e, `/${i}`))
    .filter(
      (e) =>
        e.certificateDigest === expected &&
        !interested.includes(e.examiner) &&
        e.features.length > 0 &&
        e.examinedAt >= latest.recordedAt,
    );
  if (usable.length === 0) {
    return { ...result, reasons: ["locator_can_be_copied", "no_independent_examination"] };
  }
  if (usable.some((e) => !e.matches)) return { ...result, object: "conflicts_with_record" };
  return { ...result, object: "consistent_with_record" };
}
