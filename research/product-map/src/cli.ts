/**
 *   node research/product-map/src/cli.ts build  --repo <website checkout>
 *   node research/product-map/src/cli.ts verify --repo <website checkout> [--platform <platform checkout>]
 *   node research/product-map/src/cli.ts diff   --repo <website checkout> --to <full SHA>
 *   node research/product-map/src/cli.ts compare --repo <website checkout> --platform <platform checkout>
 *
 * Reads Git objects only. The checkout is never modified and its work tree is never read.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { canonicalize } from "@generatedart/contracts";
import { compareNamespaces, diffFacts } from "./analyse.ts";
import { buildProductMap, buildRecords, type EvidenceFile } from "./build.ts";
import { STATEMENTS } from "./claims.ts";
import { extractFacts } from "./extract.ts";
import { isMapped, loadGitRevision } from "./revision.ts";

const SUBJECT = {
  repositoryId: 729939093,
  repository: "GeneratedArt/website",
  revision: "363e142fb9f636478761e80d94e6dfe752e98159",
};
/** A separate product. Compared by name only and never merged into the website map. */
const PLATFORM = {
  repository: "GeneratedArt/platform",
  revision: "a2a32db4e1c11c6f025f961d143013e2bef7e219",
};
const RECORDED_AT = "2026-12-24T00:00:00.000Z";
const fixtures = new URL("../fixtures/", import.meta.url);

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { repo: { type: "string" }, to: { type: "string" }, platform: { type: "string" } },
});
const [command] = positionals;
const { repo, to } = values;
if (repo === undefined) throw new Error("--repo is required");

const revision = loadGitRevision(repo, SUBJECT.repository, SUBJECT.revision, isMapped);

function outputs(): Map<string, string> {
  const dir = new URL("evidence/", fixtures);
  const receipts: EvidenceFile[] = readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => ({ name: f.slice(0, -5), bytes: readFileSync(new URL(f, dir)) }));
  const map = buildProductMap(revision, SUBJECT, STATEMENTS);
  const records = buildRecords(revision, SUBJECT, "website", RECORDED_AT, STATEMENTS, receipts);
  return new Map([
    ["website-363e142.map.json", `${JSON.stringify(map, null, 2)}\n`],
    ["website-363e142.records.jsonl", records.map((r) => `${canonicalize(r)}\n`).join("")],
  ]);
}

const COMPARISON = "website-vs-platform.json";
function comparison(): string {
  if (values.platform === undefined) throw new Error("--platform is required");
  const other = loadGitRevision(values.platform, PLATFORM.repository, PLATFORM.revision, isMapped);
  const result = {
    schema: "generatedart.namespace-comparison",
    version: 1,
    left: SUBJECT,
    right: PLATFORM,
    ...compareNamespaces(extractFacts(revision), extractFacts(other)),
  };
  return `${JSON.stringify(result, null, 2)}\n`;
}

if (command === "build") {
  for (const [name, body] of outputs()) writeFileSync(new URL(name, fixtures), body);
} else if (command === "verify") {
  const expected = outputs();
  if (values.platform !== undefined) expected.set(COMPARISON, comparison());
  else console.log(`${COMPARISON} not checked: pass --platform`);
  for (const [name, body] of expected) {
    if (readFileSync(new URL(name, fixtures), "utf8") !== body) {
      console.error(`${name} does not match the pinned revision`);
      process.exitCode = 1;
    }
  }
} else if (command === "diff") {
  if (to === undefined) throw new Error("--to is required");
  const other = loadGitRevision(repo, SUBJECT.repository, to, isMapped);
  const changes = diffFacts(extractFacts(revision), extractFacts(other));
  console.log(JSON.stringify(changes, null, 2));
  if (changes.length > 0) process.exitCode = 1;
} else if (command === "compare") {
  writeFileSync(new URL(COMPARISON, fixtures), comparison());
} else throw new Error("expected build, verify, diff or compare");
