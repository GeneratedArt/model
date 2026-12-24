import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client, type VersionNegotiationMode } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  type AdapterEvent,
  FakeAdapter,
  type FakeScript,
  Gateway,
  type GatewayRequest,
  type ModelDescriptor,
} from "@generatedart/gateway";
import { createContext, type Outcome } from "../../../src/core/contracts/index.ts";
import {
  claudeCodeConfig,
  codexConfig,
  launchFor,
  runLocal,
  toolDefinitions,
  toolsForStage,
} from "../../../src/mcp/clients/index.ts";
import { CATALOGUE, Registry } from "../../../src/mcp/registry/index.ts";
import { Connector, systemClock } from "../../../src/mcp/server/index.ts";
import { SESSIONS, syntheticPorts } from "../../../src/mcp/server/synthetic.ts";
import { manifest } from "../registry/support.ts";

const entry = fileURLToPath(new URL("../../../src/mcp/server/synthetic.ts", import.meta.url));
const node = process.execPath;
const launch = launchFor("atlas", { node, entry });

test("the generated configuration has a fixed command and nothing else", () => {
  const plain = launchFor("atlas", { node: "/opt/node/bin/node", entry: "/srv/model/server.ts" });
  assert.deepEqual(JSON.parse(claudeCodeConfig(plain)), {
    mcpServers: {
      "ga-cf-atlas": {
        ...{
          type: "stdio",
          command: "/opt/node/bin/node",
          args: ["/srv/model/server.ts", "atlas"],
        },
        ...{ env: {}, timeout: 40_000 },
      },
    },
  });
  assert.equal(
    codexConfig(plain, ["inspect_queue", "get_account"]),
    `[mcp_servers.ga-cf-atlas]
command = "/opt/node/bin/node"
args = ["/srv/model/server.ts", "atlas"]
env_vars = []
enabled_tools = ["get_account", "inspect_queue"]
startup_timeout_sec = 20
tool_timeout_sec = 40
`,
  );
});

test("a launch takes no relative path, shell character, variable or odd project", () => {
  const good = { node: "/opt/node", entry: "/srv/server.ts" };
  for (const bad of ["node", "./node", "/a/../b", "/a b", "/a;b", "/${HOME}/b", '/a"b', "/a\nb"]) {
    assert.throws(() => launchFor("atlas", { ...good, node: bad }), TypeError, bad);
    assert.throws(() => launchFor("atlas", { ...good, entry: bad }), TypeError, bad);
  }
  for (const project of ["", "Atlas", "a b", "--eval", "a\n", "../x"])
    assert.throws(() => launchFor(project, good), TypeError, project);
  assert.throws(() => codexConfig(launch, ['x"]\ncommand = "sh']), TypeError);
});

test("a stage limits the tools of a grant by risk", () => {
  const registry = new Registry(CATALOGUE, manifest());
  const ids = CATALOGUE.map((d) => d.id);
  const risks = (stage: Parameters<typeof toolsForStage>[2]) =>
    new Set(
      [...toolsForStage(registry, ids, stage)].map((id) => registry.get(id)?.descriptor.risk),
    );
  assert.deepEqual(risks("read_only"), new Set(["READ"]));
  assert.deepEqual(risks("planning"), new Set(["READ", "PLAN"]));
  const most = risks("supervised");
  assert.ok(!most.has("HIGH") && !most.has("DESTRUCTIVE"));
  assert.deepEqual(toolsForStage(registry, ["get_account", "run_shell"], "supervised").size, 1);
});

const model: ModelDescriptor = {
  ...{ id: "local", adapterId: "fake", runtimeName: "synthetic", revision: "r1" },
  ...{ weightsDigest: null, tokenizer: "words", quantization: "none" },
  ...{ operations: ["generate", "propose_tool"], routes: ["code"] },
  ...{ contextTokens: 100_000, maxOutputTokens: 1000, imageTokens: null },
  ...{ maxClassification: "private", enabled: true },
  rights: {
    ...{ license: "LicenseRef-synthetic", status: "verified", basis: null, expiresAt: null },
    permittedPurposes: ["engineering"],
  },
};
const request: Omit<GatewayRequest, "input"> = {
  ...{ project: "atlas", principal: { id: "agent-1", role: "reader" } },
  ...{ classification: "private", purpose: "engineering", route: "code" },
  ...{ contextLimit: 100_000, deadlineMs: 10_000 },
  budget: { maxOutputTokens: 100, maxAttempts: 1 },
};

const says = (text: string): AdapterEvent[] => [
  { type: "text", text },
  { type: "done", finish: "stop" },
];
const proposes = (name: string, args: unknown): AdapterEvent[] => [
  {
    ...{ type: "tool_call", name },
    argumentsJson: typeof args === "string" ? args : JSON.stringify(args),
  },
  { type: "done", finish: "stop" },
];

function local(script: FakeScript, edits: Partial<ModelDescriptor> = {}, maxRounds = 4) {
  const connector = new Connector(syntheticPorts(systemClock, () => undefined));
  const context = () =>
    createContext({
      ...SESSIONS["atlas"]!,
      requestId: "req_local_01",
      deadline: new Date(Date.now() + 10_000).toISOString(),
    });
  const adapter = new FakeAdapter({ script });
  const gateway = new Gateway({
    models: [{ ...model, ...edits }],
    adapters: [adapter],
    routes: [{ route: "code", models: ["local"], fallback: false }],
    tools: toolDefinitions(connector.tools(context())),
    policy: () => ({ allow: true, reason: "synthetic", policyVersion: "test" }),
  });
  const messages = [{ role: "user", content: "How is the account?" }] as const;
  return {
    adapter,
    connector,
    run: () => runLocal({ gateway, connector, context, maxRounds }, request, messages),
  };
}

test("one synthetic answer makes the whole local run synthetic", async () => {
  type Kind = "synthetic" | "observed";
  const run = async (models: readonly Kind[], tool: Kind) => {
    const { connector } = local(() => says("unused"));
    let round = 0;
    const gateway = {
      run: () => {
        const last = round === models.length - 1;
        const proposedCalls = last ? [] : [{ name: "get_account", arguments: {} }];
        const output = { kind: "text", text: "done", finish: "stop", proposedCalls };
        return Promise.resolve({ evidenceClass: models[round++], output });
      },
    } as unknown as Gateway;
    const invoke: Connector["invoke"] = async (...args) => {
      const outcome = await connector.invoke(...args);
      return { ...outcome, provenance: { ...outcome.provenance, evidenceClass: tool } };
    };
    const tools = connector.tools.bind(connector);
    const context = () =>
      createContext({
        ...{ ...SESSIONS["atlas"]!, requestId: "req_local_02" },
        deadline: new Date(Date.now() + 10_000).toISOString(),
      });
    const agent = { gateway, connector: { tools, invoke }, context, maxRounds: 4 };
    return (await runLocal(agent, request, [{ role: "user", content: "?" }])).evidenceClass;
  };
  assert.equal(await run(["observed", "observed"], "observed"), "observed");
  assert.equal(await run(["observed", "observed"], "synthetic"), "synthetic");
  assert.equal(await run(["synthetic", "observed"], "observed"), "synthetic");
});

type Ask = (tool: string, input: Record<string, unknown>) => Promise<Outcome<unknown>>;

async function overStdio(mode: VersionNegotiationMode) {
  const client = new Client({ name: "t", version: "1" }, { versionNegotiation: { mode } });
  const { command, args } = launch;
  await client.connect(new StdioClientTransport({ command, args: [...args], stderr: "ignore" }));
  const ask: Ask = async (name, input) => {
    const { structuredContent } = await client.callTool({ name, arguments: input });
    return structuredContent as Outcome<unknown>;
  };
  const names = (await client.listTools()).tools.map(({ name }) => name);
  return { ask, names, close: () => client.close() };
}

function overGateway() {
  const ask: Ask = async (tool, input) => {
    const { run } = local((_, attempt) => (attempt === 1 ? proposes(tool, input) : says("done")));
    const { calls, state } = await run();
    assert.equal(state, "answered");
    return calls[0]!.outcome;
  };
  return { ask, close: () => Promise.resolve() };
}

test("three kinds of client get the same reads and the same denials", async () => {
  const clients = [
    await overStdio("legacy"),
    await overStdio({ pin: "2026-07-28" }),
    overGateway(),
  ];
  const window = { start: "2026-01-01T00:00:00.000Z", end: "2026-01-01T01:00:00.000Z" };
  const asks: [string, Record<string, unknown>, string][] = [
    ["get_account", { accountAlias: "main" }, "ok"],
    ["inspect_queue", { queueAlias: "jobs" }, "ok"],
    ["query_queue_metrics", { queueAlias: "jobs", metricNames: ["backlog"], window }, "ok"],
    ["get_account", { accountAlias: "north" }, "denied"],
    ["inspect_queue", { queueAlias: "other" }, "denied"],
  ];
  // Only the times differ between two processes.
  const plain = (outcome: Outcome<unknown>) =>
    JSON.parse(JSON.stringify(outcome).replaceAll(/"20\d\d-[^"]*Z"/g, '"time"')) as unknown;
  try {
    for (const [tool, input, status] of asks) {
      const [first, ...others] = await Promise.all(clients.map(({ ask }) => ask(tool, input)));
      assert.equal(first?.status, status, tool);
      for (const other of others) assert.deepEqual(plain(other), plain(first), tool);
    }
  } finally {
    await Promise.all(clients.map((client) => client.close()));
  }
});

test("a local model is offered only its tools and sees their results", async () => {
  const { run, adapter } = local((_, attempt) =>
    attempt === 1 ? proposes("get_account", { accountAlias: "main" }) : says("It is fine."),
  );
  const result = await run();
  assert.deepEqual(
    [result.state, result.text, result.evidenceClass],
    ["answered", "It is fine.", "synthetic"],
  );
  assert.deepEqual(
    adapter.calls[0]?.tools.map((t) => t.name),
    ["get_account", "inspect_queue", "query_queue_metrics"],
  );
  const last = adapter.calls[1]?.messages.at(-1);
  assert.equal(last?.role, "tool");
  assert.match(last.content, /Synthetic account/);
});

test("a model without tool calls is unsupported, not failed", async () => {
  const { run, adapter } = local(() => says("x"), { operations: ["generate"] });
  const { state, reason, calls } = await run();
  assert.deepEqual([state, reason, calls.length], ["unsupported", "no_tool_calls", 0]);
  assert.equal(adapter.calls.length, 0);
  // Any other reason to refuse the model is a plain stop.
  const disabled = await local(() => says("x"), { enabled: false }).run();
  assert.deepEqual([disabled.state, disabled.reason], ["stopped", "no_route"]);
});

test("a malformed or unoffered call from a model never reaches the connector", async () => {
  for (const [tool, args] of [
    ["get_account", "{not json"],
    ["get_account", { accountAlias: "main", projectKey: "borealis" }],
    ["get_account", {}],
    ["get_zone", { zoneAlias: "site" }],
    ["run_shell", { command: "id" }],
  ] as const) {
    const { state, reason, calls } = await local(() => proposes(tool, args)).run();
    assert.deepEqual([state, reason, calls.length], ["stopped", "invalid_tool_call", 0]);
  }
});

test("a model that never stops asking is stopped", async () => {
  const script: FakeScript = () => proposes("get_account", { accountAlias: "main" });
  const { state, reason, calls } = await local(script, {}, 3).run();
  assert.deepEqual([state, reason, calls.length], ["stopped", "too_many_rounds", 3]);
});

test("a revoked tool is not offered again, and an uncertain write ends the run", async () => {
  const { adapter, connector, run } = local(() =>
    proposes("get_account", { accountAlias: "main" }),
  );
  const tools = connector.tools.bind(connector);
  let rounds = 0;
  connector.tools = (context) => (rounds++ === 0 ? tools(context) : []);
  const revoked = await run();
  assert.deepEqual([revoked.reason, adapter.calls.length], ["no_tools", 1]);

  const uncertain = local(() => proposes("get_account", { accountAlias: "main" }));
  const invoke = uncertain.connector.invoke.bind(uncertain.connector);
  uncertain.connector.invoke = async (...args) =>
    ({ ...(await invoke(...args)), status: "unknown" }) as Outcome<unknown>;
  const ended = await uncertain.run();
  assert.deepEqual([ended.reason, ended.calls.length], ["outcome_unknown", 1]);
});
