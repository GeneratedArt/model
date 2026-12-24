import { Agent, type ClientRequest, type IncomingMessage, request as httpRequest } from "node:http";
import { AdapterError } from "./errors.ts";
import type { AdapterEvent, ChatCall, ModelAdapter, ModelDescriptor, Usage } from "./types.ts";

export type Runtime = "llama.cpp" | "mlx-lm" | "ollama" | "transformers" | "vllm";

/** What each runtime's own documentation says it serves. See docs/runtimes.md. */
export const RUNTIMES: Readonly<
  Record<
    Runtime,
    { counter: "input_tokens" | "tokenize" | null; embeddings: boolean; rerank: boolean }
  >
> = {
  "llama.cpp": { counter: "input_tokens", embeddings: true, rerank: true },
  vllm: { counter: "tokenize", embeddings: true, rerank: true },
  ollama: { counter: null, embeddings: true, rerank: false },
  "mlx-lm": { counter: null, embeddings: false, rerank: false },
  transformers: { counter: null, embeddings: false, rerank: false },
};

export interface LoopbackOptions {
  readonly id: string;
  readonly runtime: Runtime;
  /** `http://127.0.0.1:<port>` or `http://[::1]:<port>`. Hostnames are refused. */
  readonly origin: string;
  readonly concurrency?: number;
  /**
   * The operator's confirmation that this server runs inference on this machine, with cloud
   * models and automatic downloads turned off. The gateway cannot detect a relaying server.
   */
  readonly attestedLocal: true;
}

const MAX_JSON_BYTES = 64 * 1024 * 1024;
const MAX_EVENT_LENGTH = 8 * 1024 * 1024;
/** Tool calls arrive in fragments that are held until the end. */
const MAX_TOOL_LENGTH = 8 * 1024 * 1024;
const MAX_TOOL_CALLS = 128;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const malformed = (usage: Usage | null = null) =>
  new AdapterError("malformed", "unexpected response", usage);
const count = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;

function parse(text: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw malformed();
  }
  if (!isObject(value)) throw malformed();
  return value;
}

const readUsage = (value: unknown): Usage => ({
  inputTokens: isObject(value) ? count(value["prompt_tokens"]) : null,
  outputTokens: isObject(value) ? count(value["completion_tokens"]) : null,
});

/** Client for the OpenAI-style HTTP API that each supported local runtime serves. */
export class LoopbackAdapter implements ModelAdapter {
  readonly id: string;
  readonly hosting = "loopback";
  readonly synthetic = false;
  readonly concurrency: number;
  readonly runtime: Runtime;
  readonly #host: string;
  readonly #port: number;
  // Its own agent, so process-wide proxy settings do not apply.
  readonly #agent = new Agent({ keepAlive: false });

  constructor(options: LoopbackOptions) {
    const url = new URL(options.origin);
    if (
      url.protocol !== "http:" ||
      !["127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.port === "" ||
      url.href !== `${url.origin}/` ||
      url.username !== ""
    ) {
      throw new Error("a local runtime needs a literal loopback address and port");
    }
    // Checked again at run time for callers that are not type-checked.
    if ((options.attestedLocal as unknown) !== true) {
      throw new Error("a local runtime needs an operator attestation");
    }
    this.id = options.id;
    this.concurrency = options.concurrency ?? 1;
    this.runtime = options.runtime;
    this.#host = url.hostname.replace(/[[\]]/g, "");
    this.#port = Number(url.port);
  }

  #name(model: ModelDescriptor): string {
    // Ollama relays models with a cloud tag through the local server.
    if (this.runtime === "ollama" && /[:-]cloud\s*$/i.test(model.runtimeName)) {
      throw new AdapterError("rejected", "cloud model on a local adapter");
    }
    return model.runtimeName;
  }

  /**
   * A runtime that names another model did not run the registered revision, and one that names
   * none leaves that unknown. Set `runtimeName` to the name the runtime reports. Ollama adds
   * its default tag.
   */
  #requireServed(reported: unknown, model: ModelDescriptor, usage: Usage | null = null): void {
    const name = model.runtimeName;
    if (reported === name) return;
    if (this.runtime === "ollama" && reported === `${name}:latest`) return;
    throw new AdapterError("rejected", "answer does not name the registered model", usage);
  }

  /** Sends one request. Redirects are never followed. */
  #post(path: string, body: unknown, signal: AbortSignal): Promise<IncomingMessage> {
    const payload = Buffer.from(JSON.stringify(body));
    return new Promise((resolve, reject) => {
      const outgoing: ClientRequest = httpRequest(
        {
          host: this.#host,
          port: this.#port,
          path,
          method: "POST",
          agent: this.#agent,
          signal,
          headers: { "content-type": "application/json", "content-length": payload.length },
        },
        (response) => {
          const status = response.statusCode ?? 0;
          if (status === 200) {
            resolve(response);
            return;
          }
          // Error bodies can quote the prompt, so they are dropped unread.
          response.destroy();
          reject(
            status === 404
              ? new AdapterError("unavailable", "model or endpoint not found")
              : status === 429 || status >= 500
                ? new AdapterError("transient", "server error")
                : new AdapterError("rejected", "request refused"),
          );
        },
      );
      outgoing.on("error", () => {
        reject(new AdapterError("unavailable", "connection failed"));
      });
      outgoing.end(payload);
    });
  }

  async #json(path: string, body: unknown, signal: AbortSignal): Promise<Record<string, unknown>> {
    const response = await this.#post(path, body, signal);
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of response as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > MAX_JSON_BYTES) throw malformed();
        chunks.push(chunk);
      }
    } catch (error) {
      if (error instanceof AdapterError) throw error;
      throw new AdapterError("interrupted", "response ended early");
    }
    return parse(Buffer.concat(chunks).toString("utf8"));
  }

  #messages(call: ChatCall): unknown[] {
    const last = call.messages.length - 1;
    return call.messages.map(({ role, content }, index) =>
      index !== last || call.images.length === 0
        ? { role, content }
        : {
            role,
            content: [
              { type: "text", text: content },
              // Always inline. A URL would make the runtime fetch it.
              ...call.images.map(({ mediaType, bytes }) => ({
                type: "image_url",
                image_url: {
                  url: `data:${mediaType};base64,${Buffer.from(bytes).toString("base64")}`,
                },
              })),
            ],
          },
    );
  }

  #chatBody(call: ChatCall): Record<string, unknown> {
    return {
      model: this.#name(call.model),
      messages: this.#messages(call),
      ...(call.tools.length === 0
        ? {}
        : { tools: call.tools.map((tool) => ({ type: "function", function: tool })) }),
    };
  }

  async *chat(call: ChatCall, signal: AbortSignal): AsyncGenerator<AdapterEvent> {
    const response = await this.#post(
      "/v1/chat/completions",
      {
        ...this.#chatBody(call),
        max_tokens: call.maxOutputTokens,
        stream: true,
        stream_options: { include_usage: true },
        ...(call.temperature === null ? {} : { temperature: call.temperature }),
        ...(call.seed === null ? {} : { seed: call.seed }),
      },
      signal,
    );
    const tools: { index: number | null; name: string; args: string }[] = [];
    let finished = false;
    let refused = false;
    let held = 0;
    for await (const data of this.#events(response)) {
      if (data === "[DONE]") return;
      const chunk = parse(data);
      if ((chunk["error"] ?? null) !== null) throw new AdapterError("transient", "error in stream");
      if (isObject(chunk["usage"])) yield { type: "usage", ...readUsage(chunk["usage"]) };
      if (chunk["model"] !== undefined) this.#requireServed(chunk["model"], call.model);
      const choices = chunk["choices"] ?? [];
      if (!Array.isArray(choices) || choices.length > 1) throw malformed();
      if (choices.length === 0) continue;
      const choice: unknown = choices[0];
      if (!isObject(choice)) throw malformed();
      this.#requireServed(chunk["model"], call.model);
      const delta = choice["delta"] ?? {};
      // An answer in a shape this does not know must not pass for an empty one.
      if (
        !isObject(delta) ||
        (choice["message"] ?? null) !== null ||
        (choice["text"] ?? null) !== null ||
        (delta["function_call"] ?? null) !== null ||
        !["string", "undefined"].includes(typeof (delta["refusal"] ?? undefined)) ||
        (choice["index"] ?? 0) !== 0 ||
        !["string", "undefined"].includes(typeof (delta["content"] ?? undefined)) ||
        !Array.isArray(delta["tool_calls"] ?? [])
      ) {
        throw malformed();
      }
      const reasoning = delta["reasoning_content"] ?? delta["reasoning"];
      if (typeof reasoning === "string" && reasoning !== "") yield { type: "progress" };
      if (typeof delta["content"] === "string" && delta["content"] !== "") {
        yield { type: "text", text: delta["content"] };
      }
      if (typeof delta["refusal"] === "string" && delta["refusal"] !== "") {
        refused = true;
        yield { type: "text", text: delta["refusal"] };
      }
      if (Array.isArray(delta["tool_calls"])) {
        for (const part of delta["tool_calls"] as unknown[]) {
          if (!isObject(part) || !isObject(part["function"])) throw malformed();
          const index = count(part["index"]);
          const { name, arguments: args } = part["function"];
          // Without an index, a name starts a new call and anything else continues the last.
          const starts = typeof name === "string" && name !== "";
          let tool = index === null ? undefined : tools.find((t) => t.index === index);
          if (index === null && !starts) tool = tools.at(-1);
          if (tool === undefined) tools.push((tool = { index, name: "", args: "" }));
          if (typeof name === "string") tool.name += name;
          if (typeof args === "string") tool.args += args;
          held +=
            (typeof name === "string" ? name.length : 0) +
            (typeof args === "string" ? args.length : 0);
          if (held > MAX_TOOL_LENGTH || tools.length > MAX_TOOL_CALLS) throw malformed();
        }
        yield { type: "progress" };
      }
      const reason = choice["finish_reason"];
      if (typeof reason === "string" && !finished) {
        finished = true;
        if (reason === "tool_calls" && tools.length === 0) throw malformed();
        for (const tool of [...tools].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))) {
          yield { type: "tool_call", name: tool.name, argumentsJson: tool.args };
        }
        if (refused) yield { type: "done", finish: "refusal" };
        else if (reason === "stop" || reason === "tool_calls")
          yield { type: "done", finish: "stop" };
        else if (reason === "length") yield { type: "done", finish: "length" };
        else if (reason === "content_filter") yield { type: "done", finish: "refusal" };
        else throw malformed();
      }
    }
  }

  /** The `data` payloads of a server-sent event stream. */
  async *#events(response: IncomingMessage): AsyncGenerator<string> {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let buffer = "";
    let data: string[] = [];
    let held = 0;
    // An event is its data lines joined, ended by a blank line. An empty one is ignored.
    const take = (line: string): string | null => {
      if (line === "") {
        const event = data.join("\n");
        data = [];
        held = 0;
        return event === "" ? null : event;
      }
      if (line.startsWith("data:")) {
        data.push(line.slice(5).replace(/^ /, ""));
        // An empty line takes memory too.
        held += line.length;
        if (held > MAX_EVENT_LENGTH) throw malformed();
      }
      return null;
    };
    try {
      for await (const chunk of response as AsyncIterable<Buffer>) {
        try {
          buffer += decoder.decode(chunk, { stream: true });
        } catch {
          throw malformed();
        }
        for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
          const event = take(buffer.slice(0, end).replace(/\r$/, ""));
          buffer = buffer.slice(end + 1);
          if (event !== null) yield event;
        }
        if (held + buffer.length > MAX_EVENT_LENGTH) throw malformed();
      }
      // The response ended cleanly, so what is left is complete even without a blank line.
      take(buffer.replace(/\r$/, ""));
      const last = take("");
      if (last !== null) yield last;
    } catch (error) {
      if (error instanceof AdapterError) throw error;
      throw new AdapterError("interrupted", "stream ended early");
    } finally {
      response.destroy();
    }
  }

  async countTokens(call: ChatCall, signal: AbortSignal): Promise<number | null> {
    const { counter } = RUNTIMES[this.runtime];
    if (counter === null) return null;
    const body = this.#chatBody(call);
    const tokens =
      counter === "input_tokens"
        ? (await this.#json("/v1/chat/completions/input_tokens", body, signal))["input_tokens"]
        : (await this.#json("/tokenize", body, signal))["count"];
    const value = count(tokens);
    if (value === null) throw malformed();
    return value;
  }

  async embed(model: ModelDescriptor, inputs: readonly string[], signal: AbortSignal) {
    if (!RUNTIMES[this.runtime].embeddings) {
      throw new AdapterError("rejected", "runtime has no embeddings endpoint");
    }
    const body = await this.#json(
      "/v1/embeddings",
      { model: this.#name(model), input: inputs, encoding_format: "float" },
      signal,
    );
    const usage = readUsage(body["usage"]);
    this.#requireServed(body["model"], model, usage);
    const vectors = this.#ordered(body["data"], inputs.length, usage, (item) => item["embedding"]);
    if (!vectors.every((v): v is number[] => Array.isArray(v))) throw malformed(usage);
    return { vectors, usage };
  }

  async rerank(
    model: ModelDescriptor,
    query: string,
    documents: readonly string[],
    signal: AbortSignal,
  ) {
    if (!RUNTIMES[this.runtime].rerank) {
      throw new AdapterError("rejected", "runtime has no rerank endpoint");
    }
    const body = await this.#json(
      "/v1/rerank",
      { model: this.#name(model), query, documents, top_n: documents.length },
      signal,
    );
    const usage = readUsage(body["usage"]);
    this.#requireServed(body["model"], model, usage);
    const scores = this.#ordered(
      body["results"],
      documents.length,
      usage,
      (item) => item["relevance_score"],
    );
    if (!scores.every((s): s is number => typeof s === "number")) throw malformed(usage);
    return { scores, usage };
  }

  /** Results may arrive in any order. Every index must appear exactly once. */
  #ordered(
    items: unknown,
    length: number,
    usage: Usage,
    pick: (item: Record<string, unknown>) => unknown,
  ): unknown[] {
    if (!Array.isArray(items) || items.length !== length) throw malformed(usage);
    const result = new Map<number, unknown>();
    for (const item of items as unknown[]) {
      if (!isObject(item)) throw malformed(usage);
      const index = count(item["index"]);
      if (index === null || index >= length || result.has(index)) throw malformed(usage);
      result.set(index, pick(item));
    }
    return Array.from({ length }, (_, index) => result.get(index));
  }
}
