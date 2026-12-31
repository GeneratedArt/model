// Runs the installed Claude Code and Codex against the synthetic server. A stand-in on a
// loopback port plays the model, so no inference is made and no account is used.
//   node packages/cloudflare/test/mcp/clients/real.ts [--codex <path>] [--claude <path>]
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { claudeCodeConfig, codexConfig, launchFor } from "../../../src/mcp/clients/index.ts";

const { values } = parseArgs({
  options: { codex: { type: "string" }, claude: { type: "string" } },
});
const entry = fileURLToPath(new URL("../../../src/mcp/server/synthetic.ts", import.meta.url));
const launch = launchFor("atlas", { node: process.execPath, entry });
const TOOLS = ["get_account", "inspect_queue", "query_queue_metrics"];
/** One read that works and one that policy refuses. */
const CALLS = [{ accountAlias: "main" }, { accountAlias: "north" }];

const event = (data: { type: string } & Record<string, unknown>) =>
  `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`;

function anthropic(n: number, tool: string): string {
  const input = CALLS[n];
  const block = input
    ? { type: "tool_use", id: `toolu_synthetic_${n}`, name: tool, input: {} }
    : { type: "text", text: "" };
  const delta = input
    ? { type: "input_json_delta", partial_json: JSON.stringify(input) }
    : { type: "text_delta", text: "done" };
  const usage = { input_tokens: 1, output_tokens: 1 };
  return [
    event({
      type: "message_start",
      message: {
        ...{ id: `msg_${n}`, type: "message", role: "assistant", model: "synthetic", content: [] },
        ...{ stop_reason: null, stop_sequence: null, usage },
      },
    }),
    event({ type: "content_block_start", index: 0, content_block: block }),
    event({ type: "content_block_delta", index: 0, delta }),
    event({ type: "content_block_stop", index: 0 }),
    event({
      type: "message_delta",
      delta: { stop_reason: input ? "tool_use" : "end_turn", stop_sequence: null },
      usage,
    }),
    event({ type: "message_stop" }),
  ].join("");
}

function responses(n: number, tool: { name: string; namespace?: string }): string {
  const input = CALLS[n];
  const item = input
    ? {
        ...{ type: "function_call", id: `fc_${n}`, call_id: `call_${n}`, ...tool },
        arguments: JSON.stringify(input),
      }
    : {
        ...{ type: "message", id: `msg_${n}`, role: "assistant" },
        content: [{ type: "output_text", text: "done", annotations: [] }],
      };
  const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 };
  return [
    event({ type: "response.created", response: { id: `resp_${n}` } }),
    event({ type: "response.output_item.done", output_index: 0, item }),
    event({ type: "response.completed", response: { id: `resp_${n}`, output: [item], usage } }),
  ].join("");
}

type Json = Record<string, unknown>;
interface Seen {
  offered: string[];
  results: string[];
  raw: Json[];
}

/** Plays the model: asks for each call in turn and keeps what the client sends back. */
async function withModel<T>(run: (port: number, seen: Seen) => Promise<T>): Promise<T> {
  const seen: Seen = { offered: [], results: [], raw: [] };
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (c: Buffer) => chunks.push(c));
    request.on("end", () => {
      let body: Json = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString()) as Json;
      } catch {
        // A probe without a body.
      }
      const path = request.url?.split("?")[0] ?? "";
      const tools = (body["tools"] ?? []) as { name?: string; type?: string; tools?: Json[] }[];
      if (request.method !== "POST" || !/\/(messages|responses)$/.test(path)) {
        response.writeHead(404).end();
        return;
      }
      seen.raw.push(body);
      const isClaude = path.endsWith("messages");
      const flat = tools.flatMap<{ name: string; namespace?: string }>((tool) => {
        if (typeof tool.name !== "string") return [];
        const name = tool.name;
        if (tool.type !== "namespace") return [{ name }];
        return (tool.tools ?? []).flatMap((inner) =>
          typeof inner["name"] === "string" ? [{ name: inner["name"], namespace: name }] : [],
        );
      });
      const namespace = `mcp__${launch.serverName.replaceAll("-", "_")}`;
      const ours = flat.filter(
        ({ name, namespace: group }) =>
          group?.replaceAll("-", "_") === namespace ||
          name.replaceAll("-", "_").startsWith(`${namespace}__`),
      );
      const target = ours.find((t) => t.name.endsWith("get_account"));
      if (target) seen.offered = ours.map((t) => t.name).sort();
      const text = JSON.stringify(body["messages"] ?? body["input"] ?? "");
      const done = CALLS.filter((_, i) =>
        text.includes(isClaude ? `toolu_synthetic_${i}` : `call_${i}`),
      ).length;
      if (done === CALLS.length) seen.results = [text];
      response.writeHead(200, { "content-type": "text/event-stream" });
      // Side requests, such as one for a title, offer no tools and get plain text.
      const n = target ? done : CALLS.length;
      response.end(
        isClaude ? anthropic(n, target?.name ?? "") : responses(n, target ?? { name: "" }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await run((server.address() as AddressInfo).port, seen);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

function start(command: string, args: string[], cwd: string, env: Record<string, string>) {
  return new Promise<{ code: number | null; output: string }>((resolve) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const keep = (c: Buffer) => (output += c.toString());
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.on("error", () => resolve({ code: null, output }));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

async function exercise(client: "claude" | "codex", binary: string) {
  const version = spawnSync(binary, ["--version"], { encoding: "utf8" });
  if (version.status !== 0) return { client, state: "not_installed" };
  const home = mkdtempSync(join(tmpdir(), "ga-client-"));
  const env = { PATH: process.env["PATH"] ?? "", HOME: home, CLOUDFLARE_API_TOKEN: "canary-shell" };
  try {
    return await withModel(async (port, seen) => {
      let run;
      if (client === "claude") {
        const config = join(home, "mcp.json");
        writeFileSync(config, claudeCodeConfig(launch));
        const allowed = TOOLS.map((t) => `mcp__${launch.serverName}__${t}`).join(",");
        run = await start(
          binary,
          [
            ...["-p", "synthetic", "--strict-mcp-config", "--mcp-config", config],
            ...["--allowedTools", allowed, "--output-format", "stream-json", "--verbose"],
          ],
          home,
          {
            ...env,
            ...{ ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_API_KEY: "synthetic" },
            // Otherwise the tools are listed only after the model searches for them.
            ENABLE_TOOL_SEARCH: "false",
            ...{ CLAUDE_CONFIG_DIR: home, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
          },
        );
      } else {
        writeFileSync(
          join(home, "config.toml"),
          [
            'model = "synthetic"',
            'model_provider = "loopback"',
            "[model_providers.loopback]",
            'name = "loopback"',
            `base_url = "http://127.0.0.1:${port}/v1"`,
            'wire_api = "responses"',
            codexConfig(launch, TOOLS),
            // Wait for this required fixture server before offering tools to the stub model.
            "required = true",
          ].join("\n"),
        );
        run = await start(
          binary,
          ["exec", "--strict-config", "--skip-git-repo-check", "--json", "synthetic"],
          home,
          { ...env, CODEX_HOME: home },
        );
      }
      const results = seen.results.join("");
      const everything = JSON.stringify(seen.raw) + run.output;
      const offered = seen.offered.map((name) => name.replace(/^.*__/, ""));
      const readAnswered = results.includes("Synthetic account");
      const denialShown = results.includes("policy_denied");
      const shellSecretSeen = everything.includes("canary-shell");
      const state =
        run.code !== 0 || shellSecretSeen
          ? "failed"
          : offered.length === TOOLS.length &&
              TOOLS.every((tool) => offered.includes(tool)) &&
              readAnswered &&
              denialShown
            ? "passed"
            : "incomplete";
      return {
        client,
        state,
        version: version.stdout.trim(),
        exitCode: run.code,
        offered,
        readAnswered,
        denialShown,
        shellSecretSeen,
        evidenceClass: "synthetic",
      };
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const found = await Promise.all([
  exercise("claude", values.claude ?? "claude"),
  exercise("codex", values.codex ?? "codex"),
]);
console.log(JSON.stringify(found, null, 2));
