// Generates src/generated/manifest.ts from the authoritative schema.
//   node packages/artwork-manifest/scripts/gen-types.mjs [--check]
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { compile } from "json-schema-to-typescript";

const root = fileURLToPath(new URL("..", import.meta.url));
const target = `${root}src/generated/manifest.ts`;
const schema = JSON.parse(readFileSync(`${root}schemas/artwork-manifest.v1.schema.json`, "utf8"));
const output = await compile(schema, "ArtworkManifest", {
  additionalProperties: false,
  bannerComment: "/* Generated from schemas/artwork-manifest.v1.schema.json. Do not edit. */",
  cwd: root,
  $refOptions: { resolve: { http: false } },
  unreachableDefinitions: false,
  maxItems: -1,
  style: { printWidth: 100 },
});

if (process.argv.includes("--check")) {
  if (readFileSync(target, "utf8") !== output) {
    console.error("Generated types are stale.");
    process.exit(1);
  }
} else writeFileSync(target, output);
