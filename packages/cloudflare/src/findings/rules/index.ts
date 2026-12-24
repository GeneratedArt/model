import { accept, type Finding, ruleSet } from "../engine/index.ts";
import { refKey } from "../../core/contracts/index.ts";
import { ACCOUNT_RULES } from "./account.ts";
import type { SecurityProfile } from "./profile.ts";
import { ZONE_RULES } from "./zone.ts";

export * from "./profile.ts";

/** Every rule of this version of the package. */
export const RULES = ruleSet<SecurityProfile>([...ZONE_RULES, ...ACCOUNT_RULES]);

/** Accepts open findings for which the profile has an exception that is in force now. */
export function applyExceptions(
  findings: readonly Finding[],
  { projectKey, environment, exceptions }: SecurityProfile,
  now: number,
): Finding[] {
  return findings.map((finding) => {
    if (finding.projectKey !== projectKey || finding.environment !== environment) return finding;
    if (finding.status !== "open") return finding;
    const found = exceptions.find(
      (e) =>
        e.ruleId === finding.rule.id &&
        e.condition === finding.condition &&
        refKey(e.resource) === refKey(finding.resource) &&
        Date.parse(e.approvedAt) <= now &&
        now < Date.parse(e.expiresAt),
    );
    if (found === undefined) return finding;
    const { owner: by, reason, evidenceRef, expiresAt } = found;
    const decidedAt = new Date(now).toISOString();
    return accept(finding, {
      ...{ decision: "accepted_risk", by, reason, evidenceRef, decidedAt, expiresAt },
    });
  });
}
