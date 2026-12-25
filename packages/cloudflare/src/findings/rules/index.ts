import { canonicalize } from "@generatedart/contracts";
import {
  accept,
  type Disposition,
  type Finding,
  profileDigest,
  reopen,
  ruleSet,
} from "../engine/index.ts";
import { refKey } from "../../core/contracts/index.ts";
import { ACCOUNT_RULES } from "./account.ts";
import type { SecurityProfile } from "./profile.ts";
import { ZONE_RULES } from "./zone.ts";

export * from "./profile.ts";

/** Every rule of this version of the package. */
export const RULES = ruleSet<SecurityProfile>([...ZONE_RULES, ...ACCOUNT_RULES]);

type Terms = Pick<Disposition, "by" | "reason" | "evidenceRef" | "expiresAt">;
const termsOf = (terms: Terms | null) =>
  terms && canonicalize([terms.by, terms.reason, terms.evidenceRef, terms.expiresAt]);

/**
 * Accepts open findings for which the profile has an exception that is in force now, and ends
 * those whose exception is gone. An exception is about the exact values that it names.
 */
export function applyExceptions(
  findings: readonly Finding[],
  profile: SecurityProfile,
  now: number,
): Finding[] {
  const { projectKey, environment, exceptions } = profile;
  return findings.map((given) => {
    if (given.projectKey !== projectKey || given.environment !== environment) return given;
    const isOurs = given.status === "accepted" && given.disposition?.source === "profile";
    if (given.status !== "open" && !isOurs) return given;
    const inForce = exceptions.filter(
      (e) =>
        e.ruleId === given.rule.id &&
        e.condition === given.condition &&
        refKey(e.resource) === refKey(given.resource) &&
        Date.parse(e.approvedAt) <= now &&
        now < Date.parse(e.expiresAt),
    );
    // Several items can break the same rule. Each of them needs its own exception, also if they
    // look the same here: the second one may be something that nobody has looked at.
    const left = inForce.toSorted((a, b) => (a.expiresAt > b.expiresAt ? -1 : 1));
    const found = [given.actual, ...given.others].map((actual) => {
      const i = left.findIndex((e) => canonicalize(e.actual) === canonicalize(actual));
      return i < 0 ? undefined : left.splice(i, 1)[0];
    });
    const known = found.filter((e) => e !== undefined);
    const [first] = known.toSorted((a, b) => (a.expiresAt < b.expiresAt ? -1 : 1));
    if (first === undefined || known.length !== found.length) {
      return isOurs ? reopen(given, now, "withdrawn", profileDigest(profile)) : given;
    }
    const { owner: by, reason, evidenceRef, expiresAt } = first;
    const terms = { by, reason, evidenceRef, expiresAt };
    if (isOurs && termsOf(given.disposition) === termsOf(terms)) return given;
    const finding = isOurs ? reopen(given, now, "withdrawn", profileDigest(profile)) : given;
    const decidedAt = new Date(now).toISOString();
    return accept(finding, {
      ...{ decision: "accepted_risk", source: "profile", decidedAt },
      ...terms,
    });
  });
}
