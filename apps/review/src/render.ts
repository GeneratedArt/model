import type { GateResult } from "./gate.ts";
import type { PatchPacket, RunSummary } from "./packet.ts";

/** Paths and test names come from the patch, so they are shown as code and cannot add markup. */
const quote = (text: string) =>
  `\`${text
    .replace(/[^\x20-\x7e]/g, "?")
    .replaceAll("`", "'")
    .replaceAll("|", "¦")
    .slice(0, 160)}\``;
const runLine = (r: RunSummary | null) =>
  r === null
    ? "not run"
    : `${r.status}: ${r.passed} passed, ${r.failed.length} failed, ${r.skipped.length} skipped`;
const bullets = (items: string[], none: string) =>
  items.length === 0 ? none : items.map((i) => `- ${i}`).join("\n");

/** A local pull request preview. Nothing here is posted anywhere. */
export function renderPacket(packet: PatchPacket, gate: GateResult): string {
  const at = (f: { path: string; line: number | null }) =>
    quote(f.line === null ? f.path : `${f.path}:${f.line}`);
  const { coverage } = packet;
  return `# Patch ${packet.patch.digest.slice(7, 19)} for ${quote(packet.taskId)}

**${gate.disposition}**${gate.reasons.length > 0 ? `: ${gate.reasons.join(", ")}` : ""}

- Base: ${quote(`${packet.subject.repository}@${packet.subject.revision}`)}
- Patch: ${quote(packet.patch.digest)}
- Author: ${quote(packet.author)}. Verified by: ${quote(packet.verifiedBy)}. Reviewer: ${gate.reviewer === null ? "none yet" : quote(gate.reviewer)}
- Evidence: ${packet.evidenceClass}. Isolation: ${packet.environment.isolation}

## Checks

| Check | Required | Outcome |
| ----- | -------- | ------- |
${packet.checks.map((c) => `| ${c.id} | ${c.required ? "yes" : "no"} | ${c.outcome} |`).join("\n")}

## Behaviour

- Oracle at base: ${runLine(packet.oracle.base)}
- Oracle with the patch: ${runLine(packet.oracle.head)}
- Suite at base: ${runLine(packet.suite.base)}
- Suite with the patch: ${runLine(packet.suite.head)}
- Base tests on patched code: ${packet.suite.baseTestsOnHead === null ? "no existing test changed" : runLine(packet.suite.baseTestsOnHead)}

## Files

${bullets(
  packet.patch.files.map((f) => `${quote(f.path)} ${f.status}, +${f.added} −${f.removed}`),
  "None.",
)}

## Regression tests

${bullets(
  packet.regressionTests.map(
    (t) =>
      `${quote(t.id)} ${t.failsWithoutFix ? "fails without the fix" : "**passes without the fix**"}`,
  ),
  "None added.",
)}

## Test integrity

${bullets(
  [
    ...packet.integrity.map((f) => `${f.rule} at ${at(f)}`),
    ...packet.suite.removedTests.map((t) => `test removed: ${quote(t)}`),
    ...packet.suite.newlySkipped.map((t) => `newly skipped: ${quote(t)}`),
  ],
  "No test was removed, skipped or weakened.",
)}

## Coverage of changed lines

${
  coverage === null
    ? "Not measured."
    : `${coverage.covered} of ${coverage.changedLines} covered, ${coverage.uncovered.length} not covered, ${coverage.unclassified} not classified.`
}

## Seeded defects

${bullets(
  packet.seededDefects.map((d) => `${d.id}: suite ${d.suite}, oracle ${d.oracle}`),
  "None.",
)}

## Security scan

A pattern scan is not a review.

${bullets(
  packet.security.findings.map((f) => `${f.rule} at ${at(f)}`),
  "No pattern matched.",
)}

## Rollback

${packet.rollback.instructions} ${packet.rollback.verified ? "This was tried and restored the base." : "**This was not verified.**"}
`;
}
