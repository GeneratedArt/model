// Writes the tool reference from the descriptors and the manifest.
//   node packages/cloudflare/test/guide/reference/write.ts
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { format, resolveConfig } from "prettier";
import { UPSTREAM } from "../../../src/core/operations/index.ts";
import { renderReference } from "../../../src/guide/reference/index.ts";
import { manifestView } from "../../../src/mcp/registry/index.ts";
import { CONNECTED, HOST_MANIFEST, HOST_TOOLS } from "../../../src/mcp/server/index.ts";

export const TARGET = fileURLToPath(
  new URL("../../../src/guide/reference/tools.md", import.meta.url),
);

export async function reference(tools = HOST_TOOLS): Promise<string> {
  const view = manifestView(HOST_MANIFEST);
  const text = renderReference({
    tools,
    connected: CONNECTED,
    lookup: (id) => view.get(id) ?? null,
    manifestDigest: HOST_MANIFEST.digest,
    schemaRevision: UPSTREAM.revision,
  });
  return format(text, { ...(await resolveConfig(TARGET)), filepath: TARGET });
}

if (import.meta.main) writeFileSync(TARGET, await reference());
