// Writes the tool reference from the descriptors and the manifest.
//   node packages/cloudflare/test/guide/reference/write.ts
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { format, resolveConfig } from "prettier";
import { MANIFEST, UPSTREAM } from "../../../src/core/operations/index.ts";
import { renderReference } from "../../../src/guide/reference/index.ts";
import { CATALOGUE, manifestView } from "../../../src/mcp/registry/index.ts";

export const TARGET = fileURLToPath(
  new URL("../../../src/guide/reference/tools.md", import.meta.url),
);

export async function reference(tools = CATALOGUE): Promise<string> {
  const view = manifestView(MANIFEST);
  const text = renderReference({
    tools,
    lookup: (id) => view.get(id) ?? null,
    manifestDigest: MANIFEST.digest,
    schemaRevision: UPSTREAM.revision,
  });
  return format(text, { ...(await resolveConfig(TARGET)), filepath: TARGET });
}

if (import.meta.main) writeFileSync(TARGET, await reference());
