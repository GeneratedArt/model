import assert from "node:assert/strict";
import http, {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, it } from "node:test";
import { Gateway, GatewayError, LoopbackAdapter, type Runtime } from "../src/index.ts";
import { allowAll, model, proposeInput, readFile, request } from "./helpers.ts";

// A scripted server on 127.0.0.1 stands in for each runtime. No runtime or model is involved.
type Handler = (body: Record<string, unknown>, response: ServerResponse, path: string) => void;
let server: Server | undefined;
afterEach(async () => {
  server?.closeAllConnections();
  await new Promise((resolve) => (server ? server.close(resolve) : resolve(null)));
  server = undefined;
});

async function gatewayFor(runtime: Runtime, handler: Handler, runtimeName = "synthetic") {
  server = createServer((incoming: IncomingMessage, response) => {
    let text = "";
    incoming.setEncoding("utf8").on("data", (part: string) => (text += part));
    incoming.on("end", () => {
      handler(JSON.parse(text) as Record<string, unknown>, response, incoming.url ?? "");
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return new Gateway({
    models: [
      model({
        adapterId: "local",
        runtimeName,
        routes: ["code", "vision", "embedding", "reranking"],
        operations: ["generate", "propose_tool", "embed", "rerank", "inspect_image"],
        imageTokens: 100,
      }),
    ],
    adapters: [
      new LoopbackAdapter({
        id: "local",
        runtime,
        origin: `http://127.0.0.1:${port}`,
        attestedLocal: true,
      }),
    ],
    routes: (["code", "vision", "embedding", "reranking"] as const).map((route) => ({
      route,
      models: ["synthetic-coder"],
      fallback: false,
    })),
    tools: [readFile],
    policy: allowAll,
  });
}

const sse = (response: ServerResponse, ...chunks: unknown[]) => {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const chunk of chunks) {
    response.write(`data: ${chunk === "[DONE]" ? chunk : JSON.stringify(chunk)}\n\n`);
  }
};
const delta = (content: Record<string, unknown>, finish_reason: string | null = null) => ({
  model: "synthetic",
  choices: [{ index: 0, delta: content, finish_reason }],
});
const usage = { choices: [], usage: { prompt_tokens: 7, completion_tokens: 2 } };
const code = (expected: string) => (error: unknown) =>
  error instanceof GatewayError &&
  error.code === expected &&
  !`${error.message}${error.stack ?? ""}`.includes("SENTINEL");

describe("loopback adapter", () => {
  it("accepts only attested literal loopback origins", () => {
    const make = (origin: string, extra: object = {}) =>
      new LoopbackAdapter({
        id: "x",
        runtime: "vllm",
        origin,
        attestedLocal: true,
        ...extra,
      });
    make("http://127.0.0.1:8080");
    make("http://[::1]:8080");
    for (const origin of [
      "http://localhost:8080",
      "https://127.0.0.1:8080",
      "http://127.0.0.1",
      "http://127.0.0.1:8080/v1",
      "http://user@127.0.0.1:8080",
      "http://192.168.1.2:8080",
      "http://example.com:8080",
    ]) {
      assert.throws(() => make(origin), /literal loopback/, origin);
    }
    assert.throws(() => make("http://127.0.0.1:8080", { attestedLocal: false }), /attestation/);
  });

  it("counts, streams and reports usage", async () => {
    const paths: string[] = [];
    const gateway = await gatewayFor("llama.cpp", (body, response, path) => {
      paths.push(path);
      if (path.endsWith("/input_tokens")) {
        response.end(JSON.stringify({ input_tokens: 7 }));
        return;
      }
      assert.deepEqual(body["stream_options"], { include_usage: true });
      assert.equal(body["max_tokens"], 50);
      const [first, second] = [Buffer.from("ż").subarray(0, 1), Buffer.from("ż").subarray(1)];
      response.writeHead(200);
      // One character split across two writes, with CRLF line endings.
      response.write(
        Buffer.concat([
          Buffer.from('data: {"model":"synthetic","choices":[{"delta":{"content":"a'),
          first,
        ]),
      );
      setImmediate(() => {
        response.write(Buffer.concat([second, Buffer.from('"}}]}\r\n\r\n')]));
        sseTail(response);
      });
    });
    const sseTail = (response: ServerResponse) => {
      for (const c of [delta({ reasoning_content: "hidden" }), delta({}, "stop"), usage]) {
        response.write(`data: ${JSON.stringify(c)}\n\n`);
      }
      response.end("data: [DONE]\n\n");
    };
    const result = await gateway.run(request());
    assert.ok(result.output.kind === "text");
    assert.equal(result.output.text, "aż");
    assert.equal(result.evidenceClass, "observed");
    assert.deepEqual(result.usage, { inputTokens: 7, outputTokens: 2 });
    assert.deepEqual(result.promptTokens, { count: 7, method: "exact" });
    assert.deepEqual(paths, ["/v1/chat/completions/input_tokens", "/v1/chat/completions"]);
  });

  it("assembles a tool call from fragments and validates it", async () => {
    const part = (args: string, name?: string) =>
      delta({ tool_calls: [{ index: 0, function: { name, arguments: args } }] });
    const send = (...parts: unknown[]) =>
      gatewayFor("vllm", (_, response, path) => {
        if (path === "/tokenize") response.end('{"count":9,"tokens":[]}');
        else {
          sse(response, ...parts, delta({}, "tool_calls"), usage, "[DONE]");
          response.end();
        }
      }).then((gateway) => gateway.run(request({ input: proposeInput })));
    const { output } = await send(part('{"pa', "read_file"), part('th":"a.ts"}'));
    assert.ok(output.kind === "text");
    assert.deepEqual(output.proposedCalls, [{ name: "read_file", arguments: { path: "a.ts" } }]);
  });

  it("detects a stream that is cut off", async () => {
    const gateway = await gatewayFor("mlx-lm", (_, response) => {
      sse(response, delta({ content: "par" }));
      setImmediate(() => response.destroy());
    });
    await assert.rejects(gateway.run(request()), code("stream_interrupted"));
  });

  it("maps failures without quoting the server", async () => {
    for (const [status, expected] of [
      [404, "model_unavailable"],
      [503, "adapter_failure"],
      [400, "adapter_failure"],
      [302, "adapter_failure"],
    ] as const) {
      let calls = 0;
      const gateway = await gatewayFor("mlx-lm", (_, response) => {
        calls++;
        response.writeHead(status, { location: "http://192.0.2.1/" });
        response.end("SENTINEL");
      });
      await assert.rejects(gateway.run(request()), code(expected));
      assert.equal(calls, 1);
      server?.closeAllConnections();
      await new Promise((resolve) => server?.close(resolve));
    }
    const gateway = await gatewayFor("mlx-lm", (_, response) => {
      sse(response, "SENTINEL");
      response.end();
    });
    await assert.rejects(gateway.run(request()), code("malformed_response"));
  });

  it("reports a runtime that is not running", async () => {
    const gateway = await gatewayFor("mlx-lm", () => undefined);
    await new Promise((resolve) => server!.close(resolve));
    await assert.rejects(gateway.run(request()), code("model_unavailable"));
  });

  it("reads every legal event framing", async () => {
    const text = JSON.stringify(delta({ content: "ok" }));
    const end = JSON.stringify(delta({}, "stop"));
    const streams = {
      "multi-line data": `data: ${text.slice(0, 1)}\ndata: ${text.slice(1)}\n\ndata: ${end}\n\n`,
      "empty data and comments": `data:\n\n: ping\n\ndata:${text}\n\nevent: x\ndata: ${end}\n\n`,
      "no final newline": `data: ${text}\n\ndata: ${end}`,
    };
    for (const [name, stream] of Object.entries(streams)) {
      const gateway = await gatewayFor("mlx-lm", (_, response) => response.end(stream));
      const { output } = await gateway.run(request());
      assert.ok(output.kind === "text" && output.text === "ok", name);
      await new Promise((resolve) => server!.close(resolve));
    }
  });

  it("separates tool calls that have no index", async () => {
    const part = (fn: object) => delta({ tool_calls: [{ function: fn }] });
    const gateway = await gatewayFor("mlx-lm", (_, response) => {
      sse(
        response,
        part({ name: "read_file", arguments: '{"path":' }),
        part({ arguments: '"a"}' }),
        part({ name: "read_file", arguments: '{"path":"b"}' }),
        delta({}, "tool_calls"),
        "[DONE]",
      );
      response.end();
    });
    const { output } = await gateway.run(request({ input: proposeInput }));
    assert.ok(output.kind === "text");
    assert.deepEqual(
      output.proposedCalls.map((c) => c.arguments["path"]),
      ["a", "b"],
    );
  });

  it("refuses an answer from another model", async () => {
    const answer = (reported?: string) => (_: unknown, response: ServerResponse) => {
      sse(response, { ...delta({ content: "x" }, "stop"), model: reported }, "[DONE]");
      response.end();
    };
    let gateway = await gatewayFor("mlx-lm", answer("synthetic"));
    assert.ok(await gateway.run(request()));
    await new Promise((resolve) => server!.close(resolve));
    for (const reported of ["other-model", undefined]) {
      gateway = await gatewayFor("mlx-lm", answer(reported));
      await assert.rejects(gateway.run(request()), code("adapter_failure"));
      await new Promise((resolve) => server!.close(resolve));
    }
  });

  it("does not take an answer it cannot read for an empty one", async () => {
    const choice = (fields: object) => ({ model: "synthetic", choices: [fields] });
    const text = delta({ content: "x" });
    for (const [name, chunk] of Object.entries({
      "a list as content": delta({ content: [{ type: "text", text: "x" }] }),
      "a whole message": choice({ index: 0, message: { content: "x" } }),
      "another choice": choice({ index: 1, delta: { content: "x" } }),
      "two choices": { model: "synthetic", choices: [text.choices[0], text.choices[0]] },
      "choices as an object": { model: "synthetic", choices: {} },
      "an empty choice slot": { model: "synthetic", choices: [null] },
      "a completion": choice({ index: 0, text: "x" }),
      "an old function call": delta({ function_call: { name: "read_file", arguments: "{}" } }),
      "a list as refusal": delta({ refusal: [{ text: "no" }] }),
      "a delta as text": choice({ index: 0, delta: "x" }),
      "tool calls as an object": delta({ tool_calls: {} }),
      "tool calls that never came": delta({}, "tool_calls"),
    })) {
      const gateway = await gatewayFor("mlx-lm", (_, response) => {
        sse(response, chunk, delta({}, "stop"), "[DONE]");
        response.end();
      });
      await assert.rejects(gateway.run(request()), code("malformed_response"), name);
      await new Promise((resolve) => server!.close(resolve));
    }
    const plain = await gatewayFor("mlx-lm", (_, response) => {
      const absent = { content: null, tool_calls: null, refusal: null, function_call: null };
      const first = delta(absent);
      sse(
        response,
        { ...first, error: null, choices: [{ ...first.choices[0], message: null, text: null }] },
        text,
        delta({}, "stop"),
        "[DONE]",
      );
      response.end();
    });
    assert.ok(await plain.run(request()));
  });

  it("reports a streamed refusal as one", async () => {
    const gateway = await gatewayFor("vllm", (_, response, path) => {
      if (path === "/tokenize") response.end('{"count":9}');
      else {
        sse(
          response,
          delta({ refusal: "I cannot " }),
          delta({ refusal: "help." }, "stop"),
          "[DONE]",
        );
        response.end();
      }
    });
    const { output, runtime } = await gateway.run(request());
    assert.ok(output.kind === "text");
    assert.deepEqual([output.text, output.finish], ["I cannot help.", "refusal"]);
    assert.equal(runtime, "vllm");
  });

  it("stops reading a runtime that sends without end", async () => {
    const block = "x".repeat(1024 * 1024);
    /** Writes until the client hangs up, and returns how many blocks were taken. */
    const flood = (runtime: Runtime, piece: string) => {
      const sent = { blocks: 0, closed: Promise.resolve() };
      const gateway = gatewayFor(runtime, (_, response) => {
        response.writeHead(200);
        sent.closed = new Promise((resolve) => response.on("close", resolve));
        const more = () => {
          if (response.destroyed || sent.blocks >= 200) return;
          sent.blocks++;
          response.write(piece, more);
        };
        more();
      });
      return { sent, gateway };
    };
    const args = delta({ tool_calls: [{ index: 0, function: { arguments: block } }] });
    const many = delta({
      tool_calls: Array.from({ length: 129 }, (_, index) => ({ index, function: { name: "a" } })),
    });
    const event = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
    const embed = { route: "embedding", input: { operation: "embed", inputs: ["a"] } } as const;
    for (const [name, piece, limit, overrides] of [
      ["one event", block, 20, {}],
      ["empty data lines", "data:\n".repeat(200_000), 20, {}],
      ["tool arguments", event(args), 20, { input: proposeInput }],
      // Small enough to sit in socket buffers, so only the refusal is checked.
      ["tool calls", event(many), 200, { input: proposeInput }],
      ["one document", block, 80, embed],
    ] as const) {
      const { sent, gateway } = flood("ollama", piece);
      await assert.rejects(
        (await gateway).run(request(overrides)),
        code("malformed_response"),
        name,
      );
      await sent.closed;
      assert.ok(sent.blocks <= limit, `${name}: ${sent.blocks}`);
      await new Promise((resolve) => server!.close(resolve));
    }
  });

  it("does not use the process-wide agent, which may point at a proxy", async (t) => {
    const createConnection = t.mock.method(http.globalAgent, "createConnection", () => {
      throw new Error("global agent used");
    });
    const gateway = await gatewayFor("mlx-lm", (_, response) => {
      sse(response, delta({ content: "ok" }, "stop"), "[DONE]");
      response.end();
    });
    assert.ok(await gateway.run(request()));
    assert.equal(createConnection.mock.callCount(), 0);
  });

  it("closes the connection when cancelled", async () => {
    const controller = new AbortController();
    let closed!: () => void;
    const wasClosed = new Promise<void>((resolve) => (closed = resolve));
    const gateway = await gatewayFor("mlx-lm", (_, response) => {
      response.on("close", closed);
      sse(response, delta({ content: "a" }));
    });
    await assert.rejects(
      gateway.stream(
        request(),
        () => {
          controller.abort();
        },
        controller.signal,
      ),
      code("cancelled"),
    );
    await wasClosed;
  });

  it("refuses Ollama cloud models before connecting", async () => {
    let calls = 0;
    const gateway = await gatewayFor("ollama", () => calls++, "some-model:120b-cloud");
    await assert.rejects(gateway.run(request()), code("adapter_failure"));
    assert.equal(calls, 0);
    await new Promise((resolve) => server!.close(resolve));
    const spaced = await gatewayFor("ollama", () => calls++, "some-model:cloud ");
    await assert.rejects(spaced.run(request()), code("adapter_failure"));
    assert.equal(calls, 0);
  });

  it("sends images inline on the last message", async () => {
    let content: unknown;
    const gateway = await gatewayFor("ollama", (body, response) => {
      content = (body["messages"] as { content: unknown }[]).at(-1)?.content;
      sse(response, delta({ content: "ok" }, "stop"), "[DONE]");
      response.end();
    });
    const bytes = Buffer.from("89504e47", "hex");
    await gateway.run(
      request({
        route: "vision",
        input: {
          operation: "inspect_image",
          messages: [{ role: "user", content: "look" }],
          images: [{ mediaType: "image/png", bytes }],
        },
      }),
    );
    assert.deepEqual(content, [
      { type: "text", text: "look" },
      { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw==" } },
    ]);
  });

  it("restores input order for embeddings and scores and rejects bad indexes", async () => {
    const reply =
      (value: unknown): Handler =>
      (_, response) => {
        response.end(JSON.stringify(value));
      };
    const embed = { operation: "embed", inputs: ["a", "b"] } as const;
    const data = [
      { index: 1, embedding: [2, 2] },
      { index: 0, embedding: [1, 1] },
    ];
    let gateway = await gatewayFor("ollama", reply({ model: "synthetic", data }));
    const embedded = await gateway.run(request({ route: "embedding", input: embed }));
    assert.deepEqual(embedded.output, {
      kind: "embeddings",
      vectors: [
        [1, 1],
        [2, 2],
      ],
    });
    await new Promise((resolve) => server!.close(resolve));

    const rerank = { operation: "rerank", query: "q", documents: ["a", "b"] } as const;
    const score = (index: number) => ({ index, relevance_score: index });
    gateway = await gatewayFor(
      "vllm",
      reply({ model: "synthetic", results: [score(1), score(0)] }),
    );
    const ranked = await gateway.run(request({ route: "reranking", input: rerank }));
    assert.deepEqual(ranked.output, { kind: "scores", scores: [0, 1] });
    await new Promise((resolve) => server!.close(resolve));

    for (const [route, input, body] of [
      ["embedding", embed, { data }],
      ["reranking", rerank, { results: [score(1), score(0)] }],
    ] as const) {
      for (const served of [{}, { model: "other" }]) {
        const usage = { prompt_tokens: 70 };
        gateway = await gatewayFor("vllm", reply({ ...served, ...body, usage }));
        await assert.rejects(gateway.run(request({ route, input })), (error) => {
          assert.ok(error instanceof GatewayError);
          assert.equal(error.attempts[0]?.reportedTokens, 70);
          return error.code === "adapter_failure";
        });
        await new Promise((resolve) => server!.close(resolve));
      }
    }

    gateway = await gatewayFor(
      "vllm",
      reply({ model: "synthetic", results: [score(1), score(1)] }),
    );
    await assert.rejects(
      gateway.run(request({ route: "reranking", input: rerank })),
      code("malformed_response"),
    );
    await new Promise((resolve) => server!.close(resolve));

    const many = { prompt_tokens: 5_000_000 };
    gateway = await gatewayFor("vllm", reply({ model: "synthetic", data: [], usage: many }));
    await assert.rejects(
      gateway.run(request({ route: "embedding", input: embed })),
      (error) => error instanceof GatewayError && error.attempts[0]?.reportedTokens === 5_000_000,
    );
    await new Promise((resolve) => server!.close(resolve));

    gateway = await gatewayFor("mlx-lm", reply({}));
    await assert.rejects(
      gateway.run(request({ route: "embedding", input: embed })),
      code("adapter_failure"),
    );
  });
});
