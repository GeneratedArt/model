import { sha256 } from "@generatedart/contracts";
import { type Clock, systemClock } from "./clock.ts";
import { AdapterError } from "./errors.ts";
import type { AdapterEvent, ChatCall, ModelAdapter, ModelDescriptor, Usage } from "./types.ts";

export type FakeStep =
  | AdapterEvent
  | { readonly type: "wait"; readonly ms: number }
  /** Never answers and ignores cancellation, like a wedged runtime. */
  | { readonly type: "hang" }
  | { readonly type: "fail"; readonly kind: AdapterError["kind"] }
  | { readonly type: "crash" };

export type FakeScript = (call: ChatCall, attempt: number) => readonly FakeStep[];

/** Words, so token counts in tests are easy to read. Not a real tokenizer. */
export const fakeTokens = (text: string): number => text.split(/\s+/).filter(Boolean).length;

const echo: FakeScript = (call) => {
  const digest = sha256(JSON.stringify(call.messages)).slice(7, 19);
  return [
    { type: "text", text: "synthetic " },
    { type: "text", text: digest },
    { type: "usage", inputTokens: countCall(call), outputTokens: 2 },
    { type: "done", finish: "stop" },
  ];
};

const countCall = (call: ChatCall) => call.messages.reduce((n, m) => n + fakeTokens(m.content), 1);

export interface FakeOptions {
  readonly id?: string;
  readonly hosting?: ModelAdapter["hosting"];
  readonly runtime?: string;
  readonly concurrency?: number;
  readonly clock?: Clock;
  readonly script?: FakeScript;
  /** False makes the gateway fall back to its upper bound. */
  readonly countsTokens?: boolean;
}

/** Deterministic, scriptable and always labelled synthetic. Performs no I/O. */
export class FakeAdapter implements ModelAdapter {
  readonly id: string;
  readonly hosting: ModelAdapter["hosting"];
  readonly synthetic = true;
  readonly runtime: string;
  readonly concurrency: number;
  readonly calls: ChatCall[] = [];
  /** Highest number of chats running at once. */
  peak = 0;
  #running = 0;
  readonly #clock: Clock;
  readonly #script: FakeScript;
  readonly #countsTokens: boolean;

  constructor(options: FakeOptions = {}) {
    this.id = options.id ?? "fake";
    this.hosting = options.hosting ?? "in_process";
    this.runtime = options.runtime ?? "fake";
    this.concurrency = options.concurrency ?? 1;
    this.#clock = options.clock ?? systemClock;
    this.#script = options.script ?? echo;
    this.#countsTokens = options.countsTokens ?? true;
  }

  async *chat(call: ChatCall, signal: AbortSignal): AsyncGenerator<AdapterEvent> {
    this.calls.push(call);
    this.peak = Math.max(this.peak, ++this.#running);
    try {
      for (const step of this.#script(call, this.calls.length)) {
        signal.throwIfAborted();
        switch (step.type) {
          case "wait":
            await new Promise<void>((resolve) => {
              const cancel = this.#clock.after(step.ms, resolve);
              const stop = () => {
                cancel();
                resolve();
              };
              signal.addEventListener("abort", stop, { once: true });
            });
            break;
          case "hang":
            await new Promise(() => undefined);
            break;
          case "fail":
            throw new AdapterError(step.kind, "scripted");
          case "crash":
            throw new Error("scripted crash with SENTINEL content");
          default:
            yield step;
        }
      }
    } finally {
      this.#running--;
    }
  }

  async countTokens(call: ChatCall): Promise<number | null> {
    return this.#countsTokens ? countCall(call) : null;
  }

  async embed(_model: ModelDescriptor, inputs: readonly string[]) {
    const vectors = inputs.map((input) =>
      [...Buffer.from(sha256(input).slice(7, 23), "hex")].map((byte) => byte / 127.5 - 1),
    );
    return { vectors, usage: this.#inputUsage(inputs) };
  }

  /** Share of query words found in the document. */
  async rerank(_model: ModelDescriptor, query: string, documents: readonly string[]) {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const scores = documents.map((document) => {
      const found = new Set(document.toLowerCase().split(/\s+/));
      return words.filter((word) => found.has(word)).length / Math.max(1, words.length);
    });
    return { scores, usage: this.#inputUsage([query, ...documents]) };
  }

  #inputUsage(texts: readonly string[]): Usage {
    return { inputTokens: texts.reduce((n, t) => n + fakeTokens(t), 0), outputTokens: 0 };
  }
}
