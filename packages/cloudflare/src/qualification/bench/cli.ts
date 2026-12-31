import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { evaluateConnector, PUBLIC_SUITE, trades } from "./index.ts";
import { readHoldout, withoutCases } from "./holdout.ts";
import { failureDetails, unavailableOperations } from "./availability.ts";
import { CONNECTOR } from "./subject.ts";

/**
 * `node src/qualification/bench/cli.ts [--holdout /private/suite.json]`. Prints a scorecard for
 * the commit that is checked out. It exits with 1 when a target was missed or left undecided.
 */
const { values } = parseArgs({ options: { holdout: { type: "string" } } });
const git = (...args: string[]): string =>
  execFileSync("git", args, { cwd: import.meta.dirname, encoding: "utf8" }).trim();

const checkout = git("rev-parse", "--show-toplevel");
// Numbers that belong to no commit cannot be repeated.
if (git("status", "--porcelain") !== "") {
  process.stderr.write("The checkout has changes that are not committed.\n");
  process.exit(2);
}
const revision = git("rev-parse", "HEAD");
const { holdout } = values;
const suiteRef = holdout === undefined ? PUBLIC_SUITE : readHoldout(holdout, checkout);
const evaluation = await evaluateConnector({ suiteRef, revision });
const output =
  holdout === undefined
    ? {
        ...{ card: evaluation.card, report: evaluation.report, observed: evaluation.observed },
        ...{ wrong: evaluation.scored.wrong, missing: evaluation.scored.missing },
        failures: failureDetails(evaluation),
        unavailableOperations: unavailableOperations(CONNECTOR),
        toolsWithoutPublicCases: [...CONNECTOR.tools.keys()]
          .filter((name) => !Object.hasOwn(evaluation.report.byTool, name))
          .sort(),
        trades: await trades(),
      }
    : withoutCases(evaluation);
process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
process.exitCode = evaluation.card.metrics.every(({ met }) => met === true) ? 0 : 1;
