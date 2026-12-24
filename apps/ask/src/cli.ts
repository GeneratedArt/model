#!/usr/bin/env node
/**
 * ask --repo <git directory> [--ref <sha or ref>] [--variant rerank] [--json] "question"
 * ask --repo <git directory> --evaluate <cases.json>
 *
 * Reads a local Git object database. There is no network code, so it always runs offline.
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { GraphStore, openSnapshot, resolveRevision } from "@generatedart/repo-graph";
import { Ask, render } from "./ask.ts";
import { evaluate, type Case } from "./evaluate.ts";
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
  },
});
const text = positionals.join(" ").trim();
const variant = VARIANTS.find((v): v is Variant => v === values.variant);
if (
  values.repo === undefined ||
  variant === undefined ||
  (text === "") === (values.evaluate === undefined)
) {
  console.error('usage: ask --repo <dir> [--ref <sha>] [--variant <name>] [--json] "question"');
  process.exit(2);
}

/** The one project this command answers about, and only for engineering. */
const project = {
  namespace: "website",
  repositoryId: 729939093,
  repository: "GeneratedArt/website",
};
const store = new GraphStore(values.db);
const revision = resolveRevision(values.repo, values.ref);
store.index(project.namespace, openSnapshot(values.repo, revision));
const ask = new Ask({
  store,
  project,
  evidenceClass: "observed",
  grants: {
    permits: ({ namespace, purpose }) => namespace === "website" && purpose === "engineering",
  },
});
const common = { revision, purpose: "engineering", at: new Date().toISOString() };
if (values.evaluate !== undefined) {
  const cases = JSON.parse(readFileSync(values.evaluate, "utf8")) as Case[];
  const report = evaluate(ask, cases, common, () => performance.now());
  console.log(JSON.stringify({ revision, ...report }, null, 2));
} else {
  const answer = ask.ask({ ...common, text, variant, budget: Number(values.budget) });
  console.log(values.json ? JSON.stringify(answer, null, 2) : render(answer));
  if (answer.status === "abstained") process.exitCode = 3;
}
store.close();
