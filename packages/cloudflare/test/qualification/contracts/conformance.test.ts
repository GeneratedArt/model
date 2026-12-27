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
  accept(compareOperations(MANIFEST.list().map(({ descriptor }) => descriptor)));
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

test("transport: a client that spoils or cuts lists is found out", async () => {
  const lists = TRANSPORT_SCENARIOS.find(({ id }) => id.startsWith("lists are complete"));
  assert.ok(lists);
  type Read = CloudflareTransport["read"];
  const spoil = (change: (outcome: Awaited<ReturnType<Read>>) => object) =>
    lists.run((ports) => {
      const client = new CloudflareTransport(ports);
      const read = async (...args: Parameters<Read>) => {
        const outcome = await client.read(...args);
        return { ...outcome, ...change(outcome) };
      };
      return { live: client.live, mutate: client.mutate.bind(client), read: read as never };
    });
  const emptied = await spoil(({ data }) => ({
    data: Array.isArray(data) ? data.map(() => ({})) : data,
  }));
  const cut = await spoil(() => ({ nextCursor: null }));
  assert.ok(emptied.some(({ rule }) => rule === "list_is_not_the_providers"));
  assert.ok(cut.some(({ rule }) => rule === "list_differs_by_page_size"));
});

test("transport: a client that guesses how a cancelled change went is found out", async () => {
  const cancelled = TRANSPORT_SCENARIOS.find(({ id }) => id.startsWith("a change cancelled"));
  assert.ok(cancelled);
  type Mutate = CloudflareTransport["mutate"];
  type Told = Awaited<ReturnType<Mutate>>;
  const told = (change: (outcome: Told, wasEarly: boolean) => object) =>
    cancelled.run((ports) => {
      const client = new CloudflareTransport(ports);
      const mutate = async (...args: Parameters<Mutate>) => {
        const wasEarly = args[2]?.aborted === true;
        const outcome = await client.mutate(...args);
        return { ...outcome, ...change(outcome, wasEarly) };
      };
      return { live: client.live, read: client.read.bind(client), mutate: mutate };
    });
  const early = (fields: object) => (_: Told, wasEarly: boolean) => (wasEarly ? fields : {});
  const refused = (fields: object) => (one: Told) =>
    one.status === "ok" || one.status === "unknown" ? {} : fields;
  const ok = { status: "ok", data: {}, error: null };
  for (const [what, change] of Object.entries({
    "always ok": () => ({ status: "ok" }),
    "always failed": () => ({ status: "failed" }),
    "ok, though it was cancelled before the start": early(ok),
    "nothing, for one cancelled before the start": early({ status: undefined }),
    "no reason, for one cancelled before the start": early({ error: null }),
    "nothing, for a refusal": refused({ status: undefined }),
    "a status that does not fit the reason": refused({ status: "partial" }),
  })) {
    const found = await told(change);
    assert.ok(
      found.some(({ rule }) => rule === "cancelled_change_misreported"),
      what,
    );
  }
  accept(await told(() => ({})));
});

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
