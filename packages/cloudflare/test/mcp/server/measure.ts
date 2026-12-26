// Time from a client's request to its answer over the pipes of a real server process.
//   node packages/cloudflare/test/mcp/server/measure.ts
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { Outcome } from "../../../src/core/contracts/index.ts";

const CALLS = 500;
const server = fileURLToPath(new URL("../../../src/mcp/server/synthetic.ts", import.meta.url));
const client = new Client({ name: "measure", version: "1.0.0" });
const begun = performance.now();
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [server, "atlas"],
    stderr: "ignore",
  }),
);
const startMs = performance.now() - begun;
const times: number[] = [];
const tally = { ok: 0, denied: 0, syntheticRequests: 0 };
await client.callTool({ name: "get_account", arguments: { accountAlias: "main" } });
for (let i = 0; i < CALLS; i++) {
  const accountAlias = i % 5 === 4 ? "north" : "main";
  const t = performance.now();
  const { structuredContent } = await client.callTool({
    name: "get_account",
    arguments: { accountAlias },
  });
  times.push(performance.now() - t);
  const { status, provenance } = structuredContent as Outcome<unknown>;
  if (status === "ok") tally.ok += 1;
  if (status === "denied") tally.denied += 1;
  tally.syntheticRequests += provenance.requests;
}
await client.close();
times.sort((a, b) => a - b);
const at = (q: number) => Number(times[Math.ceil(q * CALLS) - 1]?.toFixed(2));
console.log(
  JSON.stringify({
    ...{ evidenceClass: "synthetic", calls: CALLS, ...tally },
    ...{ startMs: Math.round(startMs), p50Ms: at(0.5), p95Ms: at(0.95), node: process.version },
  }),
);
