import { realpathSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { canonicalize } from "@generatedart/contracts";
import { ConnectorError } from "../../core/contracts/index.ts";
import { type Evaluation, publicSuite } from "./evaluate.ts";
import { type Case, parseSuite, type Suite } from "./suite.ts";

const refuse = (reason: string): ConnectorError => new ConnectorError("invalid_request", reason);

/** The question itself, whatever its ID or wording. */
const essence = ({ tool, input, pick, fault }: Case): string =>
  canonicalize({ tool, input, pick, fault });

/** A private suite must not repeat the public one, or it would measure the same thing again. */
export function requireFresh(suite: Suite, known: Suite = publicSuite()): Suite {
  const seen = new Set(known.cases.map(essence));
  if (suite.ref === known.ref) throw refuse("the private suite has the public name");
  if (suite.cases.some((one) => seen.has(essence(one))))
    throw refuse("the private suite repeats a public question");
  return suite;
}

/** Whether a real path is in a folder, following links. Throws when either does not exist. */
export function isInside(path: string, folder: string): boolean {
  const from = relative(realpathSync(folder), realpathSync(path));
  return from !== ".." && !from.startsWith(`..${sep}`) && !isAbsolute(from);
}

/** Reads a private suite. One inside the checkout could be committed, so it is refused. */
export function readHoldout(path: string, checkout: string): Suite {
  if (!isAbsolute(path)) throw refuse("the private suite needs an absolute path");
  let isPublic: boolean;
  try {
    isPublic = isInside(path, checkout);
  } catch {
    throw refuse("the private suite cannot be read");
  }
  if (isPublic) throw refuse("the private suite is public");
  if ((statSync(path).mode & 0o077) !== 0) throw refuse("others can read the private suite");
  let input: unknown;
  try {
    input = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw refuse("the private suite is no JSON");
  }
  return requireFresh(parseSuite(input));
}

/** What may leave: counts for each metric. No IDs, questions, answers or tools. */
export const withoutCases = ({ card, report }: Evaluation) => ({
  card,
  report: {
    ...{ suite: report.suite, revision: report.revision, limits: report.limits },
    ...{ states: report.states, totals: report.totals, virtualMs: report.virtualMs },
    unknown: report.unknown,
  },
});
