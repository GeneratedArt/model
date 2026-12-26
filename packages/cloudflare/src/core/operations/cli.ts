// Maintenance of the pinned provider schema. Reads local files and never the network.
//   node cli.ts pin <openapi.json> <commit>   rewrite upstream.v1.json
//   node cli.ts drift <openapi.json>          report what changed, exit 1 if anything did
//   node cli.ts inventory                     print every operation, its state and its tools
//   node cli.ts sdk <directory>               compare with the source text of the official SDK
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CATALOGUE } from "../../mcp/registry/index.ts";
import {
  compareSdk,
  detectDrift,
  inventory,
  MANIFEST,
  SELECTIONS,
  UPSTREAM,
  UpstreamDocument,
} from "./index.ts";

const PIN = new URL("./upstream.v1.json", import.meta.url);
const [command, file, revision] = process.argv.slice(2);

if (command === "pin" && file !== undefined && revision !== undefined) {
  const pin = new UpstreamDocument(readFileSync(file, "utf8")).pin(revision, SELECTIONS);
  writeFileSync(PIN, `${JSON.stringify(pin, null, 2)}\n`);
  console.log(`Pinned ${Object.keys(pin.operations).length} operations at ${revision}.`);
} else if (command === "drift" && file !== undefined) {
  const report = detectDrift(UPSTREAM, new UpstreamDocument(readFileSync(file, "utf8")));
  console.log(JSON.stringify(report, null, 2));
  if (Object.keys(report.changed).length > 0) process.exitCode = 1;
} else if (command === "inventory" && file === undefined) {
  console.log(JSON.stringify(inventory(MANIFEST, CATALOGUE), null, 2));
} else if (command === "sdk" && file !== undefined) {
  const sources = readdirSync(file, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".d.ts"))
    .map((name) => readFileSync(join(file, name), "utf8"));
  console.log(JSON.stringify(compareSdk(sources, SELECTIONS), null, 2));
} else {
  console.error(
    "Usage: cli.ts pin <openapi.json> <commit> | drift <openapi.json> | inventory | sdk <directory>",
  );
  process.exitCode = 2;
}
