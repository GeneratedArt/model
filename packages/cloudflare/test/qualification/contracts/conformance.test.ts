import assert from "node:assert/strict";
import { test } from "node:test";
import { MANIFEST } from "../../../src/core/operations/index.ts";
import { CloudflareTransport } from "../../../src/core/transport/index.ts";
import { CATALOGUE } from "../../../src/mcp/registry/index.ts";
import { Connector, serve } from "../../../src/mcp/server/index.ts";
import { SESSIONS, syntheticPorts } from "../../../src/mcp/server/synthetic.ts";
import { VirtualClock } from "../../../src/core/fixtures/index.ts";
import {
  compareOperations,
  type Finding,
  lifecycleFindings,
  mcpFindings,
  outputFindings,
  toolCoverage,
  toolMatrix,
  TRANSPORT_SCENARIOS,
} from "../../../src/qualification/contracts/index.ts";
import { peerOf } from "./peer.ts";

/** Nothing is left out: no known defect is open. */
function accept(found: readonly Finding[]): void {
  assert.deepEqual(
    found.map(({ rule, at }) => `${rule} ${at}`),
    [],
  );
}

test("the manifest agrees with a separate account of the provider's operations", () => {
  // In review: the manifest gets these with pull requests 129 and 131. The list is exact, so it
  // fails as soon as they are there.
  const awaited = [
    ...["GET /accounts/{}/builds/builds/{}", "GET /zones/{}/healthchecks/{}"],
    ...["POST /accounts/{}/billable/usage", "POST /zones/{}/rulesets/{}/rules"],
  ].map((at) => `endpoint_missing ${at}`);
  const found = compareOperations(MANIFEST.list().map(({ descriptor }) => descriptor));
  assert.deepEqual(
    found.map(({ rule, at }) => `${rule} ${at}`),
    awaited,
  );
});

test("each tool is either served by the manifest or named as a gap", (t) => {
  const { tools, ready, local, missing, disabled } = toolCoverage(
    CATALOGUE,
    MANIFEST.list().map(({ descriptor }) => descriptor),
  );
  const gaps = new Set([...missing, ...disabled].map(({ at }) => at.split(":")[0]));
  assert.equal(ready + local + gaps.size, tools);
  t.diagnostic(`${String(ready)} of ${String(tools)} tools can be served, ${String(local)} local`);
  for (const { rule, at } of [...missing, ...disabled]) t.diagnostic(`GAP: ${rule} ${at}`);
});

for (const { id, run } of TRANSPORT_SCENARIOS) {
  test(`transport: ${id}`, async () => {
    accept(await run((ports) => new CloudflareTransport(ports)));
  });
}

test("tools: every tool works when it may, and does nothing for each reason to refuse", async (t) => {
  const result = await toolMatrix((ports) => new Connector(ports));
  accept(result.findings);
  assert.equal(result.requestsWhenDenied, 0);
  assert.ok(result.denied >= 100 && result.allowed >= CATALOGUE.length);
  t.diagnostic(`${String(result.allowed)} allowed and ${String(result.denied)} denied calls`);
});

test("tools: no provider ID, secret or malformed answer gets out", async () => {
  accept(await outputFindings((ports) => new Connector(ports)));
});

test("tools: doubt, revocation, receipts and drift are reported as what they are", async () => {
  accept(await lifecycleFindings((ports) => new Connector(ports)));
});

test("mcp: the server keeps to each protocol revision", async () => {
  const clock = new VirtualClock();
  const session = SESSIONS["atlas"];
  assert.ok(session);
  accept(
    await mcpFindings({
      tool: "get_account",
      input: { accountAlias: "main" },
      visible: ["get_account", "inspect_queue", "query_queue_metrics"],
      forbidden: "list_workers",
      start: () =>
        peerOf((stdin, stdout) => {
          const log = () => undefined;
          const connector = new Connector(syntheticPorts(clock, log));
          return serve({ connector, session, clock, log, stdin, stdout });
        }),
    }),
  );
});
