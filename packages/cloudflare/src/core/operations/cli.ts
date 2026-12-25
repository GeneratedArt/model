// Maintenance of the pinned provider schema. Reads local files and never the network.
//   node cli.ts pin <openapi.json> <commit>   rewrite upstream.v1.json
//   node cli.ts drift <openapi.json>          report what changed, exit 1 if anything did
import { readFileSync, writeFileSync } from "node:fs";
import { detectDrift } from "./drift.ts";
import { SELECTIONS } from "./selection.ts";
import { UpstreamDocument, type UpstreamPin } from "./upstream.ts";

const PIN = new URL("./upstream.v1.json", import.meta.url);
const [command, file, revision] = process.argv.slice(2);

if (command === "pin" && file !== undefined && revision !== undefined) {
  const pin = new UpstreamDocument(readFileSync(file, "utf8")).pin(revision, SELECTIONS);
  writeFileSync(PIN, `${JSON.stringify(pin, null, 2)}\n`);
  console.log(`Pinned ${Object.keys(pin.operations).length} operations at ${revision}.`);
} else if (command === "drift" && file !== undefined) {
  const pin = JSON.parse(readFileSync(PIN, "utf8")) as UpstreamPin;
  const report = detectDrift(pin, new UpstreamDocument(readFileSync(file, "utf8")));
  console.log(JSON.stringify(report, null, 2));
  if (Object.keys(report.changed).length > 0) process.exitCode = 1;
} else {
  console.error("Usage: cli.ts pin <openapi.json> <commit> | drift <openapi.json>");
  process.exitCode = 2;
}
