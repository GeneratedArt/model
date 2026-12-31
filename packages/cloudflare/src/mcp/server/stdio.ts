import { randomUUID } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import {
  type JSONRPCMessage,
  Server,
  type Tool,
  type Transport,
} from "@modelcontextprotocol/server";
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { type Clock, type Context, createContext } from "../../core/contracts/index.ts";
import { toCallResult } from "../registry/index.ts";
import type { Connector } from "./connector.ts";
import type { Log } from "./log.ts";

/** A longer message ends the connection. The largest input a tool takes is 64 KiB. */
export const MAX_MESSAGE_BYTES = 1_048_576;
const MAX_CANCELLED_IDS = 4_096;

/** Who the process works for. The supervisor that starts it decides, and it never changes. */
export type Session = Pick<Context, "projectKey" | "principalId" | "environment">;

export interface HostOptions {
  readonly connector: Connector;
  readonly session: Session;
  readonly clock: Clock;
  readonly log: Log;
  readonly stdin: Readable;
  readonly stdout: Writable;
  /** The longest any call may take. */
  readonly callMs?: number;
}

export interface Host {
  /** Settles when the client has gone or `close` was called. False if a call had to be left. */
  readonly done: Promise<boolean>;
  close(): Promise<boolean>;
}

/**
 * Serves the connector to one client over a pair of pipes. Nothing a client sends, including
 * its name and the metadata of a request, changes who it acts for.
 */
export function serve(options: HostOptions): Host {
  const { connector, session, clock, log, callMs = 30_000 } = options;
  // Copy the launcher-supplied identity once, including when a launcher reuses its options.
  const identity = { ...session };
  // Fails now, and not at the first call, if the session is not valid.
  const context = () =>
    createContext({
      ...identity,
      requestId: `req_${randomUUID()}`,
      deadline: new Date(clock.now() + callMs).toISOString(),
    });
  context();

  let finish: (clean: boolean) => void;
  const done = new Promise<boolean>((resolve) => {
    finish = resolve;
  });
  let closing: Promise<boolean> | undefined;
  const wire = new Wire(
    new StdioServerTransport(options.stdin, options.stdout, { maxBufferSize: MAX_MESSAGE_BYTES }),
    log,
    () => void close(),
  );

  const handle = serveStdio(
    () => {
      // The high-level class takes its schemas from code. Ours are data and stay as reviewed.
      // eslint-disable-next-line @typescript-eslint/no-deprecated
      const server = new Server(
        { name: "generatedart-cloudflare", version: "0.0.0" },
        { capabilities: { tools: {} } },
      );
      server.setRequestHandler("tools/list", () => ({
        // The registry accepts only objects at the root of a schema.
        tools: connector.tools(context()) as Tool[],
      }));
      server.setRequestHandler("tools/call", async ({ params }, { mcpReq }) =>
        toCallResult(
          await connector.invoke(params.name, params.arguments ?? {}, context(), mcpReq.signal),
        ),
      );
      return server;
    },
    {
      transport: wire,
      maxSubscriptions: 1,
      onerror: (error) => {
        log("protocol_error", { name: error.name });
      },
    },
  );

  const close = (): Promise<boolean> =>
    (closing ??= (async () => {
      const clean = await connector.close();
      await handle.close().catch(() => undefined);
      finish(clean);
      return clean;
    })());
  return { done, close };
}

/**
 * Drops a request whose ID is still in use. Answering it would settle the first request in the
 * client's eyes while that one is still running.
 */
class Wire implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  readonly #inner: StdioServerTransport;
  readonly #open = new Set<string | number>();
  readonly #cancelled = new Set<string | number>();

  constructor(inner: StdioServerTransport, log: Log, gone: () => void) {
    this.#inner = inner;
    inner.onclose = () => {
      gone();
      this.onclose?.();
    };
    inner.onerror = (error) => this.onerror?.(error);
    inner.onmessage = (message) => {
      if ("method" in message && "id" in message) {
        if (this.#open.has(message.id) || this.#cancelled.has(message.id)) {
          log("duplicate_request");
          return;
        }
        this.#open.add(message.id);
      } else if ("method" in message && message.method === "notifications/cancelled") {
        // In-flight work may still settle after abort. Retire its ID for the session so a
        // late reply or another cancel cannot be associated with a different call.
        const id = message.params?.["requestId"];
        if ((typeof id === "string" || typeof id === "number") && this.#open.delete(id)) {
          this.#cancelled.add(id);
          if (this.#cancelled.size >= MAX_CANCELLED_IDS) gone();
        }
      }
      this.onmessage?.(message);
    };
  }

  start(): Promise<void> {
    return this.#inner.start();
  }

  send(message: JSONRPCMessage): Promise<void> {
    if (!("method" in message) && message.id !== undefined) {
      if (this.#cancelled.has(message.id)) return Promise.resolve();
      this.#open.delete(message.id);
    }
    return this.#inner.send(message);
  }

  close(): Promise<void> {
    return this.#inner.close();
  }
}
