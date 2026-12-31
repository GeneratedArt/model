import { parseTap, type ParsedReport } from "../../../packages/ci-receipts/src/parsers.ts";
import { Redactor } from "../../../packages/ci-receipts/src/redact.ts";
import { SHA } from "../../protocol/src/evidence.ts";
import type { CheckRun } from "./index.ts";

export interface ExpectedCheck {
  id: string;
  assertionIds: readonly string[];
}
/**
 * Converts existing redacted TAP observations or a normalized per-case native report using
 * the independently frozen assertion map. Counts alone cannot establish nested check coverage.
 */
export function mapChecks(
  report: Pick<ParsedReport, "complete" | "assertions">,
  expected: readonly ExpectedCheck[],
  captureDigest: string,
): CheckRun[] {
  if (
    !SHA.test(captureDigest) ||
    expected.length < 1 ||
    expected.length > 200 ||
    new Set(expected.map(({ id }) => id)).size !== expected.length
  )
    throw new Error("invalid-assertion-plan");
  const observations = new Map(report.assertions.map(({ id, outcome }) => [id, outcome]));
  if (observations.size !== report.assertions.length) throw new Error("duplicate-assertion");
  // An unexpected failure still fails the attempt. The caller retains the full report artifact.
  const failed = report.assertions.some(({ outcome }) => outcome === "fail");
  return expected.map(({ id, assertionIds }) => {
    if (assertionIds.length === 0 || !assertionIds.every((key) => SHA.test(key)))
      throw new Error("invalid-assertion-plan");
    if (failed) return { id, state: "fail", artifact: captureDigest, reason: null };
    if (!report.complete || assertionIds.some((key) => !observations.has(key)))
      return { id, state: "missing", artifact: null, reason: "assertion-incomplete" };
    if (assertionIds.some((key) => observations.get(key) !== "pass"))
      return { id, state: "skipped", artifact: null, reason: "assertion-did-not-pass" };
    return { id, state: "pass", artifact: captureDigest, reason: null };
  });
}
export function fromCapturedTap(
  text: string,
  member: string,
  expected: readonly ExpectedCheck[],
  captureDigest: string,
) {
  if (Buffer.byteLength(text) > 8 * 1024 * 1024) throw new Error("capture-too-large");
  return mapChecks(parseTap(text, member, new Redactor()), expected, captureDigest);
}
