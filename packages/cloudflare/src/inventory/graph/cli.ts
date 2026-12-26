/**
 * Prints the configured graph of a local checkout. Reads committed files with Git and nothing else.
 *   node packages/cloudflare/src/inventory/graph/cli.ts <checkout> <commit SHA> [environment]
 */
import { buildGraph } from "./graph.ts";
import { readSource } from "./source.ts";
import { snapshotFromGit } from "./checkout.ts";

const [checkout, revision, wrangler] = process.argv.slice(2);
if (checkout === undefined || revision === undefined) {
  console.error("usage: cli.ts <checkout> <commit SHA> [wrangler environment]");
  process.exit(2);
}
const environment = wrangler === "production" ? "production" : "development";
const source = snapshotFromGit(checkout, "GeneratedArt/website", revision, wrangler ?? null);
const graph = buildGraph(readSource(source), {
  environment,
  now: 0,
  maxAgeMs: 0,
});
console.log(JSON.stringify({ revision, files: source.files.map((f) => f.path), graph }, null, 2));
