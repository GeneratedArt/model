import { canonicalize } from "@generatedart/contracts";
import type { ResourceRef } from "../../core/contracts/index.ts";
import type { CheckResult, Item, Rule, SectionKind, Severity, Values } from "../engine/index.ts";
import type { AccountProfile, SecurityProfile, ZoneProfile } from "./profile.ts";

export type SecurityRule = Rule<SecurityProfile>;

/** Answers of a rule. No answer means that nothing is wrong. */
export class Answers {
  readonly results: CheckResult[] = [];

  fail(
    resource: ResourceRef,
    condition: string,
    { actual, expected }: { readonly actual: Values; readonly expected: Values },
    options: { readonly severity?: Severity; readonly basis?: "list" } = {},
  ): void {
    const { severity, basis = "item" } = options;
    this.results.push({
      ...{ resource, condition, result: "fail", basis, actual, expected },
      ...(severity === undefined ? {} : { severity }),
    });
  }

  /** A field that decides could not be read. */
  unknown(resource: ResourceRef, condition: string, expected: Values = {}): void {
    this.results.push({
      ...{ resource, condition, result: "unknown", basis: "item", actual: {}, expected },
    });
  }
}

/**
 * The item that describes something of which there is only one. If two disagree, every field is
 * unknown. Taking the first could hide the wrong one.
 */
export function single<K extends SectionKind>(
  items: readonly Item<K>[],
  isIt: (item: Item<K>) => boolean,
): Item<K> | undefined {
  const [first, ...others] = items.filter(isIt);
  if (first === undefined) return undefined;
  const same = canonicalize(first.fields);
  if (others.every(({ fields }) => canonicalize(fields) === same)) return first;
  const unknown = Object.keys(first.fields).map((name) => [name, null]);
  return { ...first, fields: Object.fromEntries(unknown) as Item<K>["fields"] };
}

type ZoneNeed = Exclude<keyof ZoneProfile, "alias">;
type AccountNeed = Exclude<keyof AccountProfile, "alias">;
type Meta = Omit<SecurityRule, "check" | "scope" | "scopes" | "known" | "remediationRef">;
type Input = Parameters<SecurityRule["check"]>[0];

/** A rule about zones for which the profile sets `need`. */
export const zoneRule = <N extends ZoneNeed>(
  need: N,
  meta: Meta,
  check: (answers: Answers, required: NonNullable<ZoneProfile[N]>, input: Input) => void,
): SecurityRule => ({
  ...{ ...meta, scope: "zone", remediationRef: `fix.${meta.id}` },
  known: ({ zones }) => zones.map((z) => z.alias),
  scopes: ({ zones }) => zones.filter((z) => z[need] !== null).map((z) => z.alias),
  check: (input) => {
    const answers = new Answers();
    const required = input.profile.zones.find((z) => z.alias === input.scopeAlias)?.[need];
    if (required !== undefined && required !== null) check(answers, required, input);
    return answers.results;
  },
});

export const accountRule = <N extends AccountNeed>(
  need: N,
  meta: Meta,
  check: (answers: Answers, required: NonNullable<AccountProfile[N]>, input: Input) => void,
): SecurityRule => ({
  ...{ ...meta, scope: "account", remediationRef: `fix.${meta.id}` },
  known: ({ accounts }) => accounts.map((a) => a.alias),
  scopes: ({ accounts }) => accounts.filter((a) => a[need] !== null).map((a) => a.alias),
  check: (input) => {
    const answers = new Answers();
    const required = input.profile.accounts.find((a) => a.alias === input.scopeAlias)?.[need];
    if (required !== undefined && required !== null) check(answers, required, input);
    return answers.results;
  },
});

/** Negative when `a` is weaker than `b`. Null when either is not in the list. */
export function compare(order: readonly string[], a: string, b: string): number | null {
  const [i, j] = [order.indexOf(a), order.indexOf(b)];
  return i < 0 || j < 0 ? null : i - j;
}
