#!/usr/bin/env node
/**
 * ask --repo <git directory> [--ref <sha or ref>] [--variant rerank] [--json] "question"
 * ask --repo <git directory> --evaluate <cases.json>
 *
 * Any repository other than GeneratedArt/website also needs --repository <owner/name> and
 * --repository-id <number>, because citations name the repository they came from.
 *
 * Citations of any other repository are marked private.
 *
 * Reads a local Git object database. There is no network code, so it always runs offline.
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { GraphStore, openSnapshot, resolveRevision } from "@generatedart/repo-graph";
import { Ask, plain, render } from "./ask.ts";
import { evaluate, type Case } from "./evaluate.ts";
import { identify, UsageError } from "./project.ts";
import { importHistory } from "../../../packages/change-history/src/history.ts";
import type { NativeMode } from "./native-retrieval.ts";
import { DEFAULT_VARIANT, VARIANTS, type Variant } from "./retrieve.ts";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    repo: { type: "string" },
    ref: { type: "string", default: "HEAD" },
    db: { type: "string", default: ":memory:" },
    variant: { type: "string", default: DEFAULT_VARIANT },
    budget: { type: "string", default: "12000" },
    offline: { type: "boolean", default: true },
    json: { type: "boolean", default: false },
    evaluate: { type: "string" },
    history: { type: "string" },
    fact: { type: "string" },
    "compare-fact": { type: "string" },
    "native-retrieve": { type: "string" },
    repository: { type: "string" },
    "repository-id": { type: "string" },
    private: { type: "boolean", default: false },
  },
});
const text = positionals.join(" ").trim();
const variant = VARIANTS.find((v): v is Variant => v === values.variant);
if (
  values.repo === undefined ||
  variant === undefined ||
  [text !== "", values.evaluate !== undefined, values.fact !== undefined].filter(Boolean).length !==
    1 ||
  (values["compare-fact"] !== undefined &&
    (values.fact === undefined || !/^[0-9a-f]{40}$/u.test(values["compare-fact"]))) ||
  (values.history !== undefined && (text === "" || values["native-retrieve"] !== undefined)) ||
  (values["native-retrieve"] !== undefined &&
    (text === "" || !["lexical", "symbol", "fusion"].includes(values["native-retrieve"])))
) {
  console.error('usage: ask --repo <dir> [--ref <sha>] [--variant <name>] [--json] "question"');
  process.exit(2);
}

const repo = values.repo;
const revision = resolveRevision(repo, values.ref);

function identified() {
  try {
    const { repository, "repository-id": id } = values;
    return identify(repo, revision, {
      ...(repository === undefined ? {} : { repository }),
      ...(id === undefined ? {} : { id }),
      private: values.private,
    });
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(error.message);
    process.exit(2);
  }
}
/** The one project this command answers about, and only for engineering. */
const { project, newer } = identified();
if (newer) {
  console.error(
    "note: this commit is newer than the audited one. Nothing here shows that it was published.",
  );
}
const store = new GraphStore(values.db);
store.indexProject(project, openSnapshot(repo, revision));
const ask = new Ask({
  store,
  project,
  evidenceClass: "observed",
  grants: {
    permits: ({ namespace, purpose }) =>
      namespace === project.namespace && purpose === "engineering",
  },
});
const common = { revision, purpose: "engineering", at: new Date().toISOString() };
if (values.evaluate !== undefined) {
  const cases = JSON.parse(readFileSync(values.evaluate, "utf8")) as Case[];
  const report = evaluate(ask, cases, common, () => performance.now());
  console.log(JSON.stringify({ revision, ...report }, null, 2));
} else if (values.history !== undefined) {
  const rows: unknown = JSON.parse(readFileSync(values.history, "utf8"));
  if (!Array.isArray(rows)) throw new Error("invalid_history_file");
  const history = importHistory(project.repositoryId, [], [{ cursor: null, next: null, rows }]);
  console.log(plain(JSON.stringify(ask.searchHistory({ ...common, text }, history.rows), null, 2)));
} else if (values.fact !== undefined) {
  const input: unknown = JSON.parse(values.fact);
  const scope = { ...common, text: "structured fact" };
  const earlier = values["compare-fact"];
  const fact =
    earlier === undefined ? ask.fact(scope, input) : ask.factDifference(scope, earlier, input);
  console.log(plain(JSON.stringify(fact, null, 2)));
  if (fact.status === "abstained" || fact.status === "unresolved") process.exitCode = 3;
} else if (values["native-retrieve"] !== undefined) {
  console.log(
    plain(
      JSON.stringify(
        ask.nativeSearch({ ...common, text }, values["native-retrieve"] as NativeMode),
        null,
        2,
      ),
    ),
  );
} else {
  const answer = ask.ask({ ...common, text, variant, budget: Number(values.budget) });
  console.log(values.json ? plain(JSON.stringify(answer, null, 2)) : render(answer));
  if (answer.status === "abstained") process.exitCode = 3;
}
store.close();
