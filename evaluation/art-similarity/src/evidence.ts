import { isPlainObject } from "../../../packages/contracts/src/index.ts";

const METHOD = "synthetic-structure-pixels/1";
const REASONS = [
  "exact-decoded-pixels",
  "same-python-structure",
  "same-geometry",
  "near-perceptual",
] as const;
type Reason = (typeof REASONS)[number];

const token = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u.test(value);

export function readSimilarityEvidence(value: unknown) {
  if (
    !isPlainObject(value) ||
    Object.keys(value).sort().join() !== "matches,method,status" ||
    value["method"] !== METHOD ||
    !Array.isArray(value["matches"]) ||
    value["matches"].length > 2_000 ||
    value["status"] !== (value["matches"].length === 0 ? "inconclusive" : "review-required")
  )
    throw new Error("invalid_similarity_evidence");

  const matches = value["matches"].map((item: unknown) => {
    if (
      !isPlainObject(item) ||
      Object.keys(item).sort().join() !== "reasons,reference,revision" ||
      !token(item["reference"]) ||
      !token(item["revision"]) ||
      !Array.isArray(item["reasons"]) ||
      item["reasons"].length === 0 ||
      item["reasons"].length > REASONS.length ||
      new Set(item["reasons"]).size !== item["reasons"].length ||
      !item["reasons"].every((reason: unknown) => REASONS.includes(reason as Reason))
    )
      throw new Error("invalid_similarity_match");
    return {
      reference: item["reference"],
      revision: item["revision"],
      reasons: item["reasons"] as Reason[],
    };
  });

  if (
    new Set(matches.map(({ reference, revision }) => JSON.stringify([reference, revision])))
      .size !== matches.length
  ) {
    throw new Error("duplicate_similarity_match");
  }
  return {
    method: METHOD,
    status: matches.length === 0 ? "inconclusive" : "review-required",
    matches,
  };
}
