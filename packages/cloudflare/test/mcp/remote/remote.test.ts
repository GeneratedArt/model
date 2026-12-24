import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";

const SRC = new URL("../../../src/", import.meta.url);

test("nothing in this package listens on a network", () => {
  const files = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((f) =>
    f.endsWith(".ts"),
  );
  assert.ok(files.length > 30);
  // A module is named after `from`, `import` or `require(`. Elsewhere "http" is only a word.
  const listens =
    /createMcpHandler|createServer|\.listen\(|["']node:(?:http|https|http2|net|tls|dgram)["']|(?:\bfrom|\bimport|\brequire|getBuiltinModule)\s*\(?\s*["'](?:http|https|http2|net|tls|dgram)["']/;
  for (const bad of [
    'import http from "node:http";',
    'import { connect } from "net";',
    'import "tls";',
    'await import("http2")',
    'require("https")',
    'process.getBuiltinModule("dgram")',
    "server.listen(0)",
  ])
    assert.match(bad, listens);
  // These read an address in a text. They open nothing.
  const parsers =
    /^import \{ (?:isIP|isIPv4|isIPv6)(?:, (?:isIP|isIPv4|isIPv6))* \} from "node:net";$/gm;
  const rest = (text: string) => text.replaceAll(parsers, "");
  assert.doesNotMatch(rest('import { isIPv4, isIPv6 } from "node:net";'), listens);
  assert.match(rest('import { isIPv4, Server } from "node:net";'), listens);
  for (const file of files)
    assert.doesNotMatch(rest(readFileSync(new URL(file, SRC), "utf8")), listens, file);
});

// What the SDK leaves to its host. The decision in README.md rests on this. If an update of the
// SDK changes an answer, the decision has to be looked at again. No socket is opened.
test("the SDK handler alone asks nobody who they are or where they come from", async () => {
  let served = 0;
  const auth: unknown[] = [];
  const handler = createMcpHandler(
    ({ authInfo }) => {
      auth.push(authInfo);
      const server = new McpServer({ name: "probe", version: "0.0.0" });
      server.registerTool("probe", { description: "Counts." }, () => {
        served++;
        return { content: [] };
      });
      return server;
    },
    { maxRequestBodySize: 4096 },
  );
  const post = (body: object, headers: Record<string, string> = {}) =>
    handler.fetch(
      new Request("http://rebound.test/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...headers,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }),
      }),
    );
  const call = { method: "tools/call", params: { name: "probe", arguments: {} } };
  try {
    const foreign = {
      origin: "https://evil.test",
      authorization: "Bearer for-another-audience",
      "mcp-session-id": "somebody-elses",
    };
    for (const headers of [{}, foreign]) {
      const response = await post(call, headers);
      assert.equal(response.status, 200);
      assert.match(await response.text(), /"result"/);
    }
    assert.equal(served, 2);
    assert.deepEqual(auth, [undefined, undefined], "a header is no identity to it");
    // It does limit the size, and it has no sessions.
    const large = { ...call, params: { ...call.params, arguments: { text: "x".repeat(4096) } } };
    assert.equal((await post(large)).status, 413);
    const get = await handler.fetch(new Request("http://rebound.test/mcp"));
    assert.equal(get.status, 405);
    assert.equal(served, 2);
  } finally {
    await handler.close();
  }
});
