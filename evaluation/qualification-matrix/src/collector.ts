import { parseTap, type ParsedReport } from "../../../packages/ci-receipts/src/parsers.ts";
import { Redactor } from "../../../packages/ci-receipts/src/redact.ts";
import { sha256 } from "../../../packages/contracts/src/index.ts";
import { evidenceDigest, LABEL, SHA } from "../../protocol/src/evidence.ts";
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
  const planned = new Set(expected.flatMap(({ assertionIds }) => assertionIds));
  if (planned.size !== expected.reduce((sum, { assertionIds }) => sum + assertionIds.length, 0))
    throw new Error("overlapping-assertion-plan");
  const results: CheckRun[] = expected.map(({ id, assertionIds }) => {
    if (
      !LABEL.test(id) ||
      id === "report.unexpected-failure" ||
      assertionIds.length === 0 ||
      !assertionIds.every((key) => SHA.test(key))
    )
      throw new Error("invalid-assertion-plan");
    const states = assertionIds.map((key) => observations.get(key));
    if (states.includes("fail"))
      return { id, state: "fail", artifact: captureDigest, reason: null };
    if (
      !report.complete ||
      states.some((state) => state === undefined || state === "missing" || state === "incomplete")
    )
      return { id, state: "missing", artifact: null, reason: "assertion-incomplete" };
    if (states.some((state) => state !== "pass"))
      return { id, state: "skipped", artifact: null, reason: "assertion-did-not-pass" };
    return { id, state: "pass", artifact: captureDigest, reason: null };
  });
  if (report.assertions.some(({ id, outcome }) => !planned.has(id) && outcome === "fail"))
    results.push({
      id: "report.unexpected-failure",
      state: "fail",
      artifact: captureDigest,
      reason: null,
    });
  return results;
}
export function tapCaptureRecord(text: string) {
  return { schema: "generatedart.captured-report/v1", format: "tap", bodyDigest: sha256(text) };
}
export function fromCapturedTap(
  text: string,
  member: string,
  expected: readonly ExpectedCheck[],
  captureDigest: string,
) {
  if (Buffer.byteLength(text) > 8 * 1024 * 1024) throw new Error("capture-too-large");
  if (evidenceDigest(tapCaptureRecord(text)) !== captureDigest)
    throw new Error("capture-digest-mismatch");
  return mapChecks(parseTap(text, member, new Redactor()), expected, captureDigest);
}
