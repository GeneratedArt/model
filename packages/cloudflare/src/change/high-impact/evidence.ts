import type { Sha256 } from "@generatedart/contracts";
import {
  compileSchema,
  ConnectorError,
  refKey,
  RESOURCE_REF_SCHEMA,
  type Check,
  type ResourceRef,
  type Schema,
} from "../../core/contracts/index.ts";
import { closed, DAY, orNull } from "../planner/index.ts";

// What has to exist before something can be lost. The records are made and kept by the owner,
// outside this connector. A caller only names them.

/** A copy that the caller cannot change while something is awaited. */
export function ownCopy<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    throw new ConnectorError("invalid_request", "the input is not plain data");
  }
}

/** An owner took a resource out of use and left it in place. */
export interface Retirement {
  readonly resource: ResourceRef;
  readonly retiredAt: string;
  /** Digest of the state it was left in. Any later change makes the record useless. */
  readonly baselineRef: Sha256;
}

/** A copy that was really restored somewhere and compared. */
export interface Backup {
  readonly resource: ResourceRef;
  readonly takenAt: string;
  /** Null if nobody tried. */
  readonly restoredAt: string | null;
  /** Whether the restored copy was the same. */
  readonly isSame: boolean;
  /** What it holds: `code`, `configuration`, `data`, or `secret:` and a name. Never a value. */
  readonly covers: readonly string[];
  readonly keptUntil: string;
}

/** Looks records up by their opaque names. Null means unknown, and unknown is not enough. */
export interface EvidenceStore {
  retirement(ref: string): Promise<Retirement | null>;
  backup(ref: string): Promise<Backup | null>;
}

export interface EvidenceRules {
  /** How long something must have been out of use. */
  readonly retiredDays: number;
  readonly backupDays: number;
  /** How long a copy must still be kept. */
  readonly keptDays: number;
}

export const DEFAULT_RULES: EvidenceRules = { retiredDays: 7, backupDays: 7, keptDays: 30 };

/**
 * The opaque name of a record. Plans and logs repeat it, so what looks like the start of a
 * common access token is not one.
 */
const OPAQUE = /^(?!gh[a-z]_|xox|npm_|glp)[a-z]{3}_[A-Za-z0-9_-]{4,36}$/;
export const isOpaqueRef = (value: string): boolean => OPAQUE.test(value);
export const EVIDENCE_REF: Schema = { type: "string", pattern: OPAQUE.source };
export const INSTANT: Schema = {
  ...{ type: "string", pattern: "^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$" },
};
export const DIGEST: Schema = { type: "string", pattern: "^sha256:[0-9a-f]{64}$" };

const checkRetirement = compileSchema<Retirement>(
  closed({ resource: RESOURCE_REF_SCHEMA, retiredAt: INSTANT, baselineRef: DIGEST }),
);
const checkBackup = compileSchema<Backup>(
  closed({
    ...{ resource: RESOURCE_REF_SCHEMA, takenAt: INSTANT, restoredAt: orNull(INSTANT) },
    ...{ isSame: { type: "boolean" }, keptUntil: INSTANT },
    covers: { type: "array", maxItems: 200, items: { type: "string", maxLength: 120 } },
  }),
);

/** A record that cannot be read is an unknown one. */
export async function lookUp<T>(find: () => Promise<unknown>, check: Check<T>): Promise<T | null> {
  try {
    const found = await find();
    return found === null ? null : check(found);
  } catch {
    return null;
  }
}

/** Days since then. NaN for a date that does not exist, which fails every comparison. */
export const daysSince = (instant: string, now: number): number =>
  (now - Date.parse(instant)) / (DAY * 1000);

export const isAbout = (record: { readonly resource: ResourceRef }, target: ResourceRef) =>
  refKey(record.resource) === refKey(target);

/** What is missing before `target` may be lost. Empty when nothing is. */
export async function missingEvidence(
  target: ResourceRef,
  refs: { readonly retirementRef: string; readonly backupRef: string },
  needs: readonly string[],
  baselineRef: Sha256 | null,
  ports: { readonly store: EvidenceStore; readonly rules: EvidenceRules; readonly now: number },
): Promise<string[]> {
  const { store, rules, now } = ports;
  const retirement = await lookUp(() => store.retirement(refs.retirementRef), checkRetirement);
  const backup = await lookUp(() => store.backup(refs.backupRef), checkBackup);
  const problems: string[] = [];
  const need = (isMet: boolean, problem: string) => {
    if (!isMet) problems.push(problem);
  };

  if (retirement === null || !isAbout(retirement, target)) {
    problems.push("no record says that it was taken out of use");
  } else {
    need(
      daysSince(retirement.retiredAt, now) >= rules.retiredDays,
      `it was out of use for less than ${rules.retiredDays} days`,
    );
    need(retirement.baselineRef === baselineRef, "it changed after it was taken out of use");
  }
  if (backup === null || !isAbout(backup, target)) {
    problems.push("no backup is known");
    return problems;
  }
  const age = daysSince(backup.takenAt, now);
  need(age >= 0 && age <= rules.backupDays, `the backup is older than ${rules.backupDays} days`);
  need(
    retirement !== null && Date.parse(backup.takenAt) >= Date.parse(retirement.retiredAt),
    "the backup is from before it was taken out of use",
  );
  const { restoredAt } = backup;
  need(
    restoredAt !== null &&
      Date.parse(restoredAt) >= Date.parse(backup.takenAt) &&
      Date.parse(restoredAt) <= now &&
      backup.isSame,
    "nobody showed that the backup can be restored",
  );
  need(
    -daysSince(backup.keptUntil, now) >= rules.keptDays,
    `the backup is kept for less than ${rules.keptDays} days`,
  );
  const uncovered = needs.filter((part) => !backup.covers.includes(part));
  need(uncovered.length === 0, `the backup lacks ${uncovered.join(", ")}`);
  return problems;
}

export const ineligible = (problems: readonly string[]) =>
  new ConnectorError("conflict", `not eligible: ${problems.join("; ")}`);
