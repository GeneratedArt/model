// node evaluation/protocol/src/cli.ts gate <cohort.json> <results.jsonl> [--seen cohort.json]... [--leaks report.json]
// node evaluation/protocol/src/cli.ts score <cohort.json> <key.json> <answers.jsonl> --repo <clone> --verifier <id> --candidate <id>
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { ContractError } from "@generatedart/contracts";
import { type LeakReport, openAnswerKey } from "./answers.ts";
import { Cohort } from "./cohort.ts";
import { evaluateGate } from "./gate.ts";
import { gitReader } from "./git.ts";
import { POLICIES } from "./levels.ts";
import { Result } from "./results.ts";
import { parseAnswer, scoreAnswer } from "./score-answer.ts";
import { code, list, obj, oneOf, str } from "./shape.ts";

const json = (path: string): unknown => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new ContractError("invalid_json", "file is missing or is not valid JSON");
  }
};
const lines = (path: string): unknown[] => {
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as unknown);
  } catch {
    throw new ContractError("invalid_json", "file is missing or is not valid JSONL");
  }
};
const leakReport = obj({
  leaks: list(
    obj({
      itemId: code,
      source: str(/^.{1,500}$/s, "a source name"),
      kind: oneOf("canary", "salt", "value"),
    }),
  ),
  valuesNotSearchable: list(code),
});

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    seen: { type: "string", multiple: true, default: [] },
    leaks: { type: "string" },
    repo: { type: "string" },
    verifier: { type: "string" },
    candidate: { type: "string", multiple: true, default: [] },
  },
});

try {
  const [command, cohortPath, second, third] = positionals;
  if (command === "gate" && cohortPath && second) {
    const cohort = Cohort.parse(json(cohortPath));
    const report = evaluateGate({
      cohort,
      policy: POLICIES[cohort.level],
      results: lines(second).map((r) => Result.parse(r)),
      seen: values.seen.map((p) => Cohort.parse(json(p))),
      leakReport:
        values.leaks === undefined
          ? null
          : (leakReport.check(json(values.leaks), "") satisfies LeakReport),
    });
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.disposition === "met" ? 0 : 1;
  } else if (
    command === "score" &&
    cohortPath &&
    second &&
    third &&
    values.repo &&
    values.verifier &&
    values.candidate.length > 0
  ) {
    const cohort = Cohort.parse(json(cohortPath));
    const key = openAnswerKey(
      second,
      cohort,
      { id: values.verifier, role: "verifier" },
      { candidates: values.candidate },
    );
    const answers = new Map(
      lines(third)
        .map(parseAnswer)
        .map((a) => [a.itemId, a]),
    );
    const readAt = gitReader(values.repo);
    const totals: Record<string, number> = { not_answered: 0 };
    for (const entry of key.entries) {
      const answer = answers.get(entry.itemId);
      const { outcome, reasons } =
        answer === undefined
          ? { outcome: "not_answered", reasons: ["no_answer_supplied"] }
          : scoreAnswer(answer, entry.expected, readAt);
      totals[outcome] = (totals[outcome] ?? 0) + 1;
      // The expected value is never printed.
      console.log(JSON.stringify({ itemId: entry.itemId, outcome, reasons }));
    }
    console.log(JSON.stringify({ total: key.entries.length, ...totals }));
  } else {
    console.error("usage: cli.ts gate <cohort> <results> | score <cohort> <key> <answers>");
    process.exitCode = 2;
  }
} catch (error) {
  if (!(error instanceof ContractError)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
