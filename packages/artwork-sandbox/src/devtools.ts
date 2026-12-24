import type { Readable, Writable } from "node:stream";

export type Json = Record<string, unknown>;
export type DevtoolsListener = (method: string, params: Json, session: string | undefined) => void;

interface Pending {
  resolve: (value: Json) => void;
  reject: (error: Error) => void;
}

const MAX_MESSAGE = 32 * 1024 * 1024;

/** Minimal DevTools client over Chromium's pipe, so no debugging port is open. */
export class Devtools {
  #next = 0;
  readonly #pending = new Map<number, Pending>();
  readonly #out: Writable;
  #parts: Buffer[] = [];
  #size = 0;
  #closed = false;

  constructor(out: Writable, input: Readable, listener: DevtoolsListener) {
    this.#out = out;
    out.on("error", () => {
      this.close();
    });
    input.on("error", () => {
      this.close();
    });
    input.on("close", () => {
      this.close();
    });
    input.on("data", (chunk: Buffer) => {
      if (this.#closed) return;
      let rest = chunk;
      for (let end = rest.indexOf(0); end !== -1; end = rest.indexOf(0)) {
        const message = Buffer.concat([...this.#parts, rest.subarray(0, end)]).toString("utf8");
        this.#parts = [];
        this.#size = 0;
        rest = rest.subarray(end + 1);
        try {
          this.#receive(JSON.parse(message) as Json, listener);
        } catch {
          // A thrown error here would end the host process. The browser is not trusted.
          this.close();
          return;
        }
      }
      this.#size += rest.length;
      if (this.#size > MAX_MESSAGE) this.close();
      else if (rest.length > 0) this.#parts.push(rest);
    });
  }

  #receive(message: Json, listener: DevtoolsListener) {
    if (typeof message["id"] !== "number") {
      listener(
        String(message["method"]),
        (message["params"] ?? {}) as Json,
        message["sessionId"] as string | undefined,
      );
      return;
    }
    const waiting = this.#pending.get(message["id"]);
    this.#pending.delete(message["id"]);
    if (message["error"]) waiting?.reject(new Error("devtools command failed"));
    else waiting?.resolve((message["result"] ?? {}) as Json);
  }

  send(method: string, params: Json = {}, sessionId?: string): Promise<Json> {
    if (this.#closed) return Promise.reject(new Error("browser closed"));
    const id = ++this.#next;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#out.write(JSON.stringify({ id, method, params, sessionId }) + "\0");
    });
  }

  close() {
    this.#closed = true;
    for (const p of this.#pending.values()) p.reject(new Error("browser closed"));
    this.#pending.clear();
  }
}
