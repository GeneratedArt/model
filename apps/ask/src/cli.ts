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
import { GraphStore, isAncestor, openSnapshot, resolveRevision } from "@generatedart/repo-graph";
import { Ask, plain, render } from "./ask.ts";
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
  (text === "") === (values.evaluate === undefined)
) {
  console.error('usage: ask --repo <dir> [--ref <sha>] [--variant <name>] [--json] "question"');
  process.exit(2);
}

const revision = resolveRevision(values.repo, values.ref);

/** The audited commit. The website's history contains it or leads up to it. */
const BASELINE = "363e142fb9f636478761e80d94e6dfe752e98159";
const WEBSITE = { repositoryId: 729939093, repository: "GeneratedArt/website" };
function contains(repo: string, older: string, newer: string): boolean {
  try {
    return isAncestor(repo, older, newer);
  } catch {
    return false;
  }
}
const later = contains(values.repo, BASELINE, revision);
const isWebsite = later || contains(values.repo, revision, BASELINE);

const id = Number(values["repository-id"]);
const named = values.repository !== undefined && Number.isSafeInteger(id) && id > 0;
const short = named
  ? (values.repository ?? "")
      .replace(/\.git$/i, "")
      .split("/")
      .at(-1)
      ?.toLowerCase() || "other"
  : "website";
// The name "website" is also the namespace of its evidence, so nothing else may use it.
const claimsWebsite = !named || short === "website" || id === WEBSITE.repositoryId;
if (claimsWebsite && !isWebsite) {
  console.error("this is not GeneratedArt/website: give its own --repository and --repository-id");
  process.exit(2);
}
if (claimsWebsite && later && revision !== BASELINE) {
  console.error(
    "note: this commit is newer than the audited one. Nothing here shows that it was published.",
  );
}
/** The one project this command answers about, and only for engineering. */
const project = {
  namespace: short,
  ...(claimsWebsite ? WEBSITE : { repositoryId: id, repository: values.repository ?? "" }),
  classification: claimsWebsite && !values.private ? ("public" as const) : ("private" as const),
};
const store = new GraphStore(values.db);
store.index(project.namespace, openSnapshot(values.repo, revision));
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
} else {
  const answer = ask.ask({ ...common, text, variant, budget: Number(values.budget) });
  console.log(values.json ? plain(JSON.stringify(answer, null, 2)) : render(answer));
  if (answer.status === "abstained") process.exitCode = 3;
}
store.close();
