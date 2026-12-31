import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client, type VersionNegotiationMode } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { Outcome } from "../../../src/core/contracts/index.ts";
import type { Adapter } from "../../../src/mcp/registry/index.ts";
import { logTo, serve, type Session } from "../../../src/mcp/server/index.ts";
import { account, answer } from "../registry/support.ts";
import { MAIN, setUp, tick, untilStopped } from "./support.ts";

const SERVER = fileURLToPath(new URL("../../../src/mcp/server/synthetic.ts", import.meta.url));
const SESSION: Session = {
  projectKey: "atlas",
  principalId: "agent:fixture",
  environment: "development",
};
const WINDOW = { start: "2026-01-01T00:00:00.000Z", end: "2026-01-01T01:00:00.000Z" };
/** Variables a careless shell might hold. None of them may matter to the server. */
const NOISE = {
  CLOUDFLARE_API_TOKEN: "canary-environment",
  CLOUDFLARE_ACCOUNT_ID: "canary-environment",
  GA_PROJECT: "borealis",
};

async function connect(session: string, mode: VersionNegotiationMode) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--disable-warning=ExperimentalWarning", SERVER, session],
    env: NOISE,
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const client = new Client(
    { name: "fixture", version: "1.0.0" },
    { versionNegotiation: { mode } },
  );
  await client.connect(transport);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    return { ...result, outcome: result.structuredContent as Outcome<unknown> };
  };
  return { client, call, log: () => stderr };
}

for (const [mode, version] of [
  ["legacy", "2025-11-25"],
  [{ pin: "2026-07-28" }, "2026-07-28"],
] as const) {
  test(`a client that speaks ${version} lists and calls tools of a real process`, async () => {
    const { client, call, log } = await connect("atlas", mode);
    try {
      assert.equal(client.getNegotiatedProtocolVersion(), version);
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map((t) => t.name).sort(), [
        "get_account",
        "inspect_queue",
        "query_queue_metrics",
      ]);
      const metric = { queueAlias: "jobs", metricNames: ["backlog"], window: WINDOW };
      for (const [name, args] of [
        ["get_account", MAIN],
        ["inspect_queue", { queueAlias: "jobs" }],
        ["query_queue_metrics", metric],
      ] as const) {
        const { outcome, isError } = await call(name, args);
        assert.deepEqual([isError, outcome.status], [false, "ok"], name);
        assert.equal(outcome.provenance.evidenceClass, "synthetic");
      }
      const refused: [string, Record<string, unknown>, string][] = [
        ["get_zone", { zoneAlias: "site" }, "operation_missing"],
        ["list_workers", {}, "not_granted"],
        ["run_shell", { command: "id" }, "unknown_tool"],
        ["get_account", { accountAlias: "north" }, "policy_denied"],
        ["get_account", { ...MAIN, projectKey: "borealis" }, "invalid_input"],
      ];
      for (const [name, args, rule] of refused) {
        const { outcome, isError } = await call(name, args);
        assert.deepEqual([isError, outcome.error?.reason], [true, rule], name);
        assert.equal(outcome.provenance.requests, 0);
      }
    } finally {
      await client.close();
    }
    assert.doesNotMatch(log(), /canary|north|run_shell/);
  });
}

test("each project sees only its own tools and resources", async () => {
  const { client, call } = await connect("borealis", "legacy");
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map((t) => t.name),
      ["get_account"],
    );
    assert.equal((await call("get_account", { accountAlias: "north" })).outcome.status, "ok");
    assert.equal((await call("get_account", MAIN)).outcome.status, "denied");
  } finally {
    await client.close();
  }
});

/** Starts the program and returns what it wrote and how it ended. */
async function launch(args: string[], input: string, signal?: NodeJS.Signals) {
  const child = spawn(process.execPath, [...args], { env: NOISE });
  const out = { stdout: "", stderr: "" };
  child.stdout.on("data", (c: Buffer) => (out.stdout += c.toString()));
  const started = new Promise<void>((resolve) => {
    child.stderr.on("data", (c: Buffer) => {
      out.stderr += c.toString();
      if (out.stderr.includes('"started"')) resolve();
    });
  });
  const ended = once(child, "close");
  child.stdin.on("error", () => undefined);
  child.stdin.write(input);
  if (signal) {
    await started;
    child.kill(signal);
  } else child.stdin.end();
  const [code] = (await ended) as [number | null];
  return { ...out, code };
}

test("a launch without one known session is refused", async () => {
  const launches = [[], ["unknown"], ["atlas", "extra"], ["__proto__"]];
  for (const one of launches.map((args) => launch([SERVER, ...args], ""))) {
    const { code, stdout, stderr } = await one;
    assert.deepEqual([code, stdout], [2, ""]);
    assert.match(stderr, /"launch_refused"/);
  }
});

test("the process ends when its input ends or it is told to stop", async () => {
  const [ended, stopped] = await Promise.all([
    launch([SERVER, "atlas"], ""),
    launch([SERVER, "atlas"], "", "SIGTERM"),
  ]);
  assert.equal(ended.code, 0);
  assert.equal(stopped.code, 0);
  assert.match(stopped.stderr, /"stopped","clean":"true"/);
});

test("only the protocol reaches standard output", async () => {
  const module = JSON.stringify(new URL("../../../src/mcp/server/index.ts", import.meta.url).href);
  const script = `
    const { runProcess, Connector } = await import(${module});
    const { syntheticPorts, SESSIONS } = await import(${module.replace("index.ts", "synthetic.ts")});
    setTimeout(() => console.log("private-text"), 0);
    await runProcess(({ clock, log }) => {
      console.log("private-text");
      return { session: SESSIONS.atlas, connector: new Connector(syntheticPorts(clock, log)) };
    });`;
  const ping = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`;
  const { stdout, stderr } = await launch(["--input-type=module", "-e", script], ping);
  for (const line of stdout.split("\n").filter(Boolean))
    assert.equal((JSON.parse(line) as { jsonrpc: string }).jsonrpc, "2.0");
  assert.doesNotMatch(stdout + stderr, /private-text/);
  assert.match(stderr, /"stray_output"/);
});

/** Speaks raw lines to a server in this process. */
function raw(adapter: Adapter = async () => answer(account)) {
  const set = setUp({ get_account: adapter });
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const { connector, clock } = set;
  const lines: { id?: unknown; result?: Record<string, unknown>; error?: { code: number } }[] = [];
  stdout.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString().split("\n").filter(Boolean))
      lines.push(JSON.parse(line) as (typeof lines)[number]);
  });
  const log = (event: (typeof set.logged)[number]) => void set.logged.push(event);
  const host = serve({ connector, session: SESSION, clock, log, stdin, stdout });
  const say = async (message: unknown) => {
    const text = typeof message === "string" ? message : JSON.stringify(message);
    stdin.write(`${text}\n`);
    for (let i = 0; i < 20; i++) await tick();
  };
  const open = async () => {
    const params = {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "t", version: "1" },
    };
    await say({ jsonrpc: "2.0", id: 0, method: "initialize", params });
    await say({ jsonrpc: "2.0", method: "notifications/initialized" });
  };
  const call = (id: number, more: object = {}) =>
    say({
      ...{ jsonrpc: "2.0", id, method: "tools/call" },
      params: { name: "get_account", arguments: MAIN, ...more },
    });
  return { ...set, stdin, lines, host, say, open, call };
}

test("an unknown version, broken lines and unknown methods do not end the connection", async () => {
  const { say, lines, call, host } = raw();
  const params = {
    protocolVersion: "1999-01-01",
    capabilities: {},
    clientInfo: { name: "t", version: "1" },
  };
  await say({ jsonrpc: "2.0", id: 0, method: "initialize", params });
  assert.match(lines[0]?.result?.["protocolVersion"] as string, /^202\d-/);
  await say({ jsonrpc: "2.0", method: "notifications/initialized" });
  for (const bad of ["{not json", "[]", "42", '{"jsonrpc":"1.0","id":5,"method":"tools/list"}'])
    await say(bad);
  await say({ jsonrpc: "2.0", id: 6, method: "resources/list" });
  assert.equal(lines.find((l) => l.id === 6)?.error?.code, -32601);
  await say({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: 5 } });
  assert.ok(lines.find((l) => l.id === 7)?.error);
  await call(8);
  assert.equal(lines.find((l) => l.id === 8)?.result?.["isError"], false);
  await host.close();
});

test("a client cannot choose who it acts for", async () => {
  const { open, call, audit, host } = raw();
  await open();
  await call(1, { _meta: { projectKey: "borealis", principalId: "owner:root" } });
  await call(2, { arguments: { ...MAIN, principalId: "owner:root" } });
  assert.deepEqual(
    audit.events.map((e) => [e.projectKey, e.principalId, e.status]),
    [
      ["atlas", "agent:fixture", "ok"],
      ["atlas", "agent:fixture", "failed"],
    ],
  );
  assert.notEqual(audit.events[0]?.requestId, audit.events[1]?.requestId);
  await host.close();
});

test("a repeated request ID does not start a second call", async () => {
  let calls = 0;
  let release = () => {};
  const { open, call, lines, logged, host } = raw(async () => {
    calls += 1;
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return answer(account);
  });
  await open();
  await call(1);
  await call(1);
  assert.deepEqual([calls, logged], [1, ["duplicate_request"]]);
  release();
  for (let i = 0; i < 20; i++) await tick();
  assert.equal(lines.filter((l) => l.id === 1).length, 1);
  await call(1);
  assert.equal(calls, 2, "a finished ID may be used again");
  release();
  await host.close();
});

test("a cancelled request stops its call and retires its ID", async () => {
  let aborted = 0;
  const { open, call, say, lines, connector, host } = raw((call, signal) => {
    signal.addEventListener("abort", () => (aborted += 1));
    return untilStopped(call, signal);
  });
  await open();
  await call(1);
  assert.equal(connector.running, 1);
  await say({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
  assert.deepEqual([aborted, connector.running], [1, 0]);
  assert.equal(lines.filter((l) => l.id === 1).length, 0, "a cancelled request is not answered");
  await call(1);
  assert.equal(connector.running, 0, "a cancelled ID is retired");
  await say({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } });
  await call(2);
  assert.equal(connector.running, 1, "an unknown cancel does not retire an unused ID");
  await say({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
  assert.equal(connector.running, 1, "a replay cannot interrupt a different call");
  await host.close();
});

test("a client that goes away, or sends far too much, ends its calls", async () => {
  for (const leave of [
    (stdin: PassThrough) => stdin.end(),
    (stdin: PassThrough) => stdin.write("x".repeat(1_100_000)),
  ]) {
    const { open, call, stdin, host, connector } = raw(untilStopped);
    await open();
    await call(1);
    leave(stdin);
    assert.equal(await host.done, true);
    assert.equal(connector.running, 0);
  }
});

test("the log replaces every text that is not a plain name", () => {
  let text = "";
  const log = logTo({ write: (chunk: string) => ((text += chunk), true) }, () => 0);
  log("protocol_error", { name: "TypeError", count: 2, detail: "token=abc secret text" });
  assert.deepEqual(JSON.parse(text), {
    ...{ at: "1970-01-01T00:00:00.000Z", event: "protocol_error" },
    ...{ name: "TypeError", count: 2, detail: "withheld" },
  });
});
