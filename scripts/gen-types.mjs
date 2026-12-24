// Generates TypeScript types from the authoritative JSON Schemas.
//   node scripts/gen-types.mjs           write
//   node scripts/gen-types.mjs --check   fail if the checked-in output is stale
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { compile } from "json-schema-to-typescript";

const contracts = fileURLToPath(new URL("../packages/contracts/", import.meta.url));
const schemaDir = `${contracts}schemas/`;
const target = `${contracts}src/generated/records.ts`;

const bundle = JSON.parse(readFileSync(`${schemaDir}records.v1.schema.json`, "utf8"));
const output = await compile(bundle, "EvidenceRecordV1", {
  additionalProperties: false,
  bannerComment:
    "/* Generated from packages/contracts/schemas/records.v1.schema.json by `pnpm gen:types`. Do not edit. */",
  cwd: schemaDir,
  $refOptions: { resolve: { http: false } },
  unreachableDefinitions: false,
  maxItems: -1,
});

if (process.argv.includes("--check")) {
  if (readFileSync(target, "utf8") !== output) {
    console.error("Generated types are stale. Run `pnpm gen:types` and commit the result.");
    process.exit(1);
  }
  console.log("Generated types match the schemas.");
} else {
  writeFileSync(target, output);
  console.log(`Wrote ${target}`);
}
