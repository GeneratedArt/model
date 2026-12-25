import { type Sha256, structuredDigest } from "@generatedart/contracts";
import type { Diagnosis, IncidentInput, PlanInput } from "./records.ts";

/**
 * Text from people, models and logs, made harmless for an issue: no mention that notifies
 * somebody, no link, no reference to another issue, no HTML and no Markdown that could hide or
 * imitate a part of the draft.
 */
export function inert(value: string): string {
  return value
    .normalize("NFKC")
    .replaceAll(/[\p{Cc}\p{Cf}\s]+/gu, " ")
    .replaceAll(/\b(?:https?|ftp|javascript|data):\S*/gi, "[link removed]")
    .replaceAll(/[\\`*_{}[\]()<>#+!|~@&]/g, (c) => `&#${c.charCodeAt(0)};`)
    .trim();
}

export interface IssueDraft {
  readonly title: string;
  readonly body: string;
  /** The issue that this belongs to. Null means that a person may open a new one. */
  readonly existingIssue: number | null;
}

/** What a person approves for posting. It is another kind of digest than that of a change. */
export const draftDigestOf = ({ title, body }: IssueDraft): Sha256 =>
  structuredDigest("github/issue-draft/v1", { title, body });

/** The issue a person could post. Nothing here can post it. */
export function draftIssue(
  id: string,
  incident: IncidentInput,
  sightings: number,
  diagnosis: Diagnosis | null,
  plan: PlanInput | null,
  existingIssue: number | null,
): IssueDraft {
  const { kind, severity, resource, evidence } = incident;
  const where = `${resource.kind} \`${resource.alias}\` in ${resource.environment}`;
  const lines = [
    `**Draft. Nobody has posted or approved this.**`,
    `**Simulated. Every repair here ran, or would run, against fixtures only.**`,
    `- Incident: \`${id}\``,
    `- Seen: ${sightings} ${sightings === 1 ? "time" : "times"}`,
    `- Where: ${where}`,
    `- Severity: ${severity}`,
    `- Evidence: ${evidence.map(({ digest }) => `\`${digest}\``).join(", ")}`,
  ];
  if (diagnosis) {
    lines.push("", "## Possible causes", "");
    for (const h of diagnosis.hypotheses) {
      const leading = h.id === diagnosis.leading ? " (leading)" : "";
      lines.push(
        `- \`${h.id}\`${leading}: ${inert(h.statement)}`,
        `  - For: ${h.supports.length} receipts. Against: ${h.contradicts.length}`,
        `  - Would decide it: ${inert(h.test)}`,
      );
    }
    if (diagnosis.leading === null) lines.push("", "The evidence does not decide between them.");
  }
  if (plan) {
    const steps = (part: PlanInput["steps"]) =>
      part.map((s, i) => `${i + 1}. \`${s.operationId}\` on \`${s.target.alias}\``);
    lines.push("", "## Plan", "", inert(plan.summary), "", ...steps(plan.steps));
    if (plan.cloudPlan !== null) lines.push("", `Exact requests: cloud plan \`${plan.cloudPlan}\``);
    lines.push("", "To undo it:", "", ...steps(plan.recovery));
    lines.push("", `Checks before: ${plan.requiredChecks.map((c) => `\`${c}\``).join(", ")}`);
    lines.push("", `Checks after: ${plan.postchecks.map((c) => `\`${c}\``).join(", ")}`);
  }
  return {
    title: `[${severity}] ${kind.replaceAll("_", " ")} on ${resource.kind} ${resource.alias}`,
    body: `${lines.join("\n")}\n`,
    existingIssue,
  };
}
