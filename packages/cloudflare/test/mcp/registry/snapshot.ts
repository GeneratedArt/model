// Rewrites the snapshot of the catalogue:  node test/mcp/registry/snapshot.ts
// Refuses a changed tool that kept its version, because approvals and docs name versions.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CATALOGUE, Registry } from "../../../src/mcp/registry/index.ts";
import { manifest } from "./support.ts";

export interface Entry {
  readonly version: number;
  readonly risk: string;
  readonly digest: string;
}
const file = fileURLToPath(new URL("fixtures/catalogue.json", import.meta.url));

export const recorded = () => JSON.parse(readFileSync(file, "utf8")) as Record<string, Entry>;
export const current = (): Record<string, Entry> =>
  Object.fromEntries(
    new Registry(CATALOGUE, manifest()).tools().map(({ descriptor: d, digest }) => {
      const { version, risk } = d;
      return [d.id, { version, risk, digest }];
    }),
  );

/** Tools that changed without a new version. */
export const silentChanges = (
  before: Record<string, Entry>,
  after: Record<string, Entry>,
): string[] =>
  Object.entries(after)
    .filter(([id, now]) => {
      const then = before[id];
      return then && then.version === now.version && then.digest !== now.digest;
    })
    .map(([id]) => id);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const after = current();
  const silent = process.argv.includes("--first") ? [] : silentChanges(recorded(), after);
  if (silent.length > 0) {
    console.error(`Raise the version of: ${silent.join(", ")}`);
    process.exit(1);
  }
  writeFileSync(file, `${JSON.stringify(after, null, 2)}\n`);
}
