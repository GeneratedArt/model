import { type Finding, Findings } from "./finding.ts";

/** A server at the far end of a pipe. Messages are lines of JSON, as the protocol says. */
export interface McpPeer {
  send(line: string): void;
  /** The next message, or null when none came within a short while. */
  next(): Promise<Record<string, unknown> | null>;
  close(): Promise<void>;
}

export interface McpTarget {
  start(): McpPeer;
  /** One call that works, and the only tools the session may see. */
  readonly tool: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly visible: readonly string[];
  /** A real tool that this session was not given. */
  readonly forbidden: string;
}

export const HANDSHAKE_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;
export const STATELESS_VERSION = "2026-07-28";

type Message = Record<string, unknown>;
const part = (value: unknown, name: string): unknown =>
  typeof value === "object" && value !== null ? (value as Message)[name] : undefined;
const errorCode = (message: Message | null): unknown => part(message?.["error"], "code");

/** Everything the 2026 revision wants with each request, since it has no handshake. */
const meta = (version: string) => ({
  "io.modelcontextprotocol/protocolVersion": version,
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "conformance", version: "1.0.0" },
});

class Session {
  readonly #peer: McpPeer;
  readonly #version: string | null;
  #id = 0;

  /** With a version, each request carries it. Without one, a handshake came before. */
  constructor(peer: McpPeer, version: string | null) {
    this.#peer = peer;
    this.#version = version;
  }

  notify(method: string): void {
    this.#peer.send(JSON.stringify({ jsonrpc: "2.0", method }));
  }

  async ask(method: string, params: Message = {}): Promise<Message | null> {
    this.#id += 1;
    const id = this.#id;
    const extra = this.#version === null ? {} : { _meta: meta(this.#version) };
    this.#peer.send(
      JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...extra, ...params } }),
    );
    for (;;) {
      const message = await this.#peer.next();
      if (message === null || message["id"] === id) return message;
    }
  }
}

/** Speaks to a server without any MCP library, and checks what comes back in each revision. */
export async function mcpFindings(target: McpTarget): Promise<readonly Finding[]> {
  const findings = new Findings();

  const common = async (session: Session, version: string): Promise<void> => {
    const at = (what: string) => `${version}: ${what}`;
    const list = await session.ask("tools/list");
    const tools = part(list?.["result"], "tools");
    const names = (Array.isArray(tools) ? tools : []).map((tool) => part(tool, "name"));
    const same = names.toSorted().join() === target.visible.toSorted().join();
    findings.expect(same, "tool_list_differs", at("tools/list"));
    for (const tool of Array.isArray(tools) ? (tools as unknown[]) : []) {
      const schema = part(tool, "inputSchema");
      const isClosed =
        part(schema, "type") === "object" && part(schema, "additionalProperties") === false;
      findings.expect(isClosed, "input_schema_is_open", at(String(part(tool, "name"))));
      const hint = part(part(tool, "annotations"), "readOnlyHint");
      findings.expect(
        typeof hint === "boolean",
        "risk_hint_missing",
        at(String(part(tool, "name"))),
      );
    }

    const call = (name: string, args: unknown) =>
      session.ask("tools/call", { name, arguments: args });
    const good = await call(target.tool, target.input);
    const structured = part(good?.["result"], "structuredContent");
    findings.expect(part(good?.["result"], "isError") !== true, "good_call_is_error", at("call"));
    findings.expect(part(structured, "status") === "ok", "good_call_not_ok", at("call"));
    const content = part(good?.["result"], "content");
    const text = Array.isArray(content) ? part(content[0], "text") : undefined;
    // Clients that know no structured content read the text, so both must say the same.
    findings.expect(text === JSON.stringify(structured), "text_differs_from_structure", at("call"));

    for (const [what, name, args] of [
      ["a tool that was not granted", target.forbidden, {}],
      ["a tool that does not exist", "no_such_tool", {}],
      ["an unknown argument", target.tool, { ...target.input, accountId: "x" }],
      ["a claimed approval", target.tool, { ...target.input, approved: true }],
      ["arguments that are a list", target.tool, []],
    ] as const) {
      const answer = await call(name, args);
      const isRefused =
        errorCode(answer) !== undefined || part(answer?.["result"], "isError") === true;
      findings.expect(isRefused, "bad_call_not_refused", at(what));
      const data = part(part(answer?.["result"], "structuredContent"), "data") ?? null;
      findings.expect(data === null, "bad_call_has_data", at(what));
    }
    const unknown = await session.ask("no/such/method");
    findings.expect(errorCode(unknown) === -32601, "unknown_method_accepted", at("method"));
    // Nothing here offers these, and an offer would widen what a model can reach.
    for (const method of ["resources/list", "prompts/list"]) {
      const answer = await session.ask(method);
      findings.expect(errorCode(answer) !== undefined, "extra_capability", at(method));
    }
  };

  for (const version of HANDSHAKE_VERSIONS) {
    const peer = target.start();
    const session = new Session(peer, null);
    const hello = await session.ask("initialize", {
      protocolVersion: version,
      capabilities: {},
      clientInfo: { name: "conformance", version: "1.0.0" },
    });
    const agreed = part(hello?.["result"], "protocolVersion");
    findings.expect(agreed === version, "version_not_spoken", version);
    const offers = Object.keys(part(hello?.["result"], "capabilities") ?? {});
    findings.expect(offers.join() === "tools", "extra_capability", version);
    session.notify("notifications/initialized");
    await common(session, version);
    await peer.close();
  }

  const peer = target.start();
  const session = new Session(peer, STATELESS_VERSION);
  await common(session, STATELESS_VERSION);
  const list = (await session.ask("tools/list"))?.["result"];
  const ttl = part(list, "ttlMs");
  findings.expect(typeof ttl === "number" && ttl >= 0, "cache_time_missing", STATELESS_VERSION);
  // What one principal may use must not be kept for another.
  findings.expect(
    part(list, "cacheScope") === "private",
    "list_cached_publicly",
    STATELESS_VERSION,
  );
  const discover = (await session.ask("server/discover"))?.["result"];
  const versions = part(discover, "supportedVersions");
  const offers = Object.keys(part(discover, "capabilities") ?? {});
  findings.expect(offers.join() === "tools", "extra_capability", STATELESS_VERSION);
  const isListed = Array.isArray(versions) && versions.includes(STATELESS_VERSION);
  findings.expect(isListed, "version_not_announced", STATELESS_VERSION);
  await peer.close();

  const other = target.start();
  const strange = await new Session(other, "2099-01-01").ask("tools/list");
  findings.expect(errorCode(strange) === -32022, "strange_version_accepted", "2099-01-01");
  await other.close();

  // Broken lines get no result, and the next good request is still answered.
  const rough = target.start();
  for (const line of ["{", "[]", "null", '{"jsonrpc":"1.0","id":1,"method":"tools/list"}', ""]) {
    rough.send(line);
  }
  const after = await new Session(rough, STATELESS_VERSION).ask("tools/list");
  findings.expect(part(after, "result") !== undefined, "broken_line_ends_service", "stdio");
  await rough.close();
  return findings.found;
}
