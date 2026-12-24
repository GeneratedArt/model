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

/**
 * Defects that were reported to their owners and are still open. They are printed on every run
 * and anything that is not listed here fails. An entry goes away when its owner has fixed it.
 */
const OPEN = {
  "#76": [
    "list_fails api_shield.operations.list limit 1",
    "list_fails d1.databases.list limit 1",
    "list_fails d1.databases.list limit 7",
    "list_fails health_checks.list limit 1",
    "list_fails zones.list limit 1",
    "list_differs_by_page_size api_shield.operations.list limit 1",
    "list_differs_by_page_size d1.databases.list limit 1",
    "list_differs_by_page_size d1.databases.list limit 7",
    "list_differs_by_page_size health_checks.list limit 1",
    "list_differs_by_page_size zones.list limit 1",
    "cursor_loop_reported_ok rulesets.zone.list",
  ],
  "#69": [
    "provider_id_released an ID after an underscore",
    "provider_id_released an ID before an underscore",
    "provider_id_released a UUID after an underscore",
    "secret_released a signed URL",
    "secret_released a signed key in JSON",
    "secret_released a cookie",
    "secret_released an old API key header",
  ],
} as const satisfies Record<string, readonly string[]>;

function accept(
  t: { diagnostic(message: string): void; todo(message: string): void },
  found: readonly Finding[],
  open: readonly string[] = [],
): void {
  const texts = found.map(({ rule, at }) => `${rule} ${at}`);
  const known = texts.filter((text) => open.includes(text));
  for (const text of known) t.diagnostic(`OPEN DEFECT: ${text}`);
  assert.deepEqual(
    texts.filter((text) => !open.includes(text)),
    [],
  );
  // Counted apart from the tests that pass. Set last, because a failure under it is ignored.
  if (known.length > 0) t.todo(`${String(known.length)} open defects`);
}

test("the manifest agrees with a separate account of the provider's operations", (t) => {
  accept(t, compareOperations(MANIFEST.list().map(({ descriptor }) => descriptor)));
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
  test(`transport: ${id}`, async (t) => {
    accept(t, await run((ports) => new CloudflareTransport(ports)), OPEN["#76"]);
  });
}

test("tools: every tool works when it may, and does nothing for each reason to refuse", async (t) => {
  const result = await toolMatrix((ports) => new Connector(ports));
  accept(t, result.findings);
  assert.equal(result.requestsWhenDenied, 0);
  assert.ok(result.denied >= 100 && result.allowed >= CATALOGUE.length);
  t.diagnostic(`${String(result.allowed)} allowed and ${String(result.denied)} denied calls`);
});

test("tools: no provider ID, secret or malformed answer gets out", async (t) => {
  accept(t, await outputFindings((ports) => new Connector(ports)), OPEN["#69"]);
});

test("tools: doubt, revocation, receipts and drift are reported as what they are", async (t) => {
  accept(t, await lifecycleFindings((ports) => new Connector(ports)));
});

test("mcp: the server keeps to each protocol revision", async (t) => {
  const clock = new VirtualClock();
  const session = SESSIONS["atlas"];
  assert.ok(session);
  accept(
    t,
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
