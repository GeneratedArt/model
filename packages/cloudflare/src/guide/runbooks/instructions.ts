import { ERROR_CODES } from "../../core/contracts/index.ts";
import { MANIFEST } from "../../core/operations/index.ts";
import type { PlanStatus } from "../../change/planner/index.ts";
import { CATALOGUE } from "../../mcp/registry/index.ts";
import type { Mode } from "../../qualification/certification/index.ts";

/** After that somebody has to compare a page with the code and the provider's documentation. */
const MAX_AGE_DAYS = 90;
const DAY = 86_400_000;

/** An operation such as `queues.list`. */
const OPERATION = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/u;
/** A tool, an error code, a state or a mode. */
const NAME = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/u;
/** Fields of an answer, which have a dot but are no operations. */
const FIELDS = ["coverage.missing", "provenance.requests"];
/** States of a plan and modes of a certification. The types make sure that they exist. */
const STATES: readonly PlanStatus[] = ["recovery_required"];
const MODES: readonly Mode[] = ["real_read", "dev_write"];

/**
 * What is wrong with a page. Every name in code marks must exist, because a person will follow it
 * at a bad moment. A name of an unknown sort counts as wrong.
 */
export function checkInstructions(page: string, { now }: { readonly now: number }): string[] {
  const problems: string[] = [];
  const checked = /^<!-- checked (\d{4}-\d\d-\d\d) -->$/mu.exec(page)?.[1];
  const at = checked === undefined ? NaN : Date.parse(`${checked}T00:00:00.000Z`);
  if (Number.isNaN(at)) problems.push("no date");
  else if (at > now) problems.push("checked in the future");
  else if (Math.floor((now - at) / DAY) > MAX_AGE_DAYS)
    problems.push(`not checked for ${MAX_AGE_DAYS} days`);

  const known = new Set<string>([
    ...MANIFEST.list().map(({ descriptor }) => descriptor.id),
    ...CATALOGUE.map(({ id }) => id),
    ...[...ERROR_CODES, ...FIELDS, ...STATES, ...MODES],
  ]);
  const prose = page.replaceAll(/^```.*?^```/gmsu, "");
  for (const [, word = ""] of prose.matchAll(/`([^`\n]+)`/gu))
    if ((OPERATION.test(word) || NAME.test(word)) && !known.has(word))
      problems.push(`unknown: ${word}`);
  return [...new Set(problems)];
}
