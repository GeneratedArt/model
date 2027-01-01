import { spawn } from "node:child_process";
import {
  decode,
  encode,
  type Frame,
  type Invocation,
  type NativeError,
} from "../../../native/contracts/v1/frames.mjs";

export interface Executables {
  readonly supervisor: string;
  readonly python: string;
  readonly worker: string;
  readonly args?: readonly string[];
}

type Complete = Extract<Frame, { type: "result" }>;
export type Reply =
  | { readonly state: "result"; readonly chunks: readonly string[]; readonly result: Complete }
  | { readonly state: "error"; readonly code: NativeError };

const failed = (code: NativeError): Reply => ({ state: "error", code });

const WIRE_BYTES = 256 * 1024;
const FRAME_BYTES = 65_536;
const RECEIPT_BYTES = 4096;

export interface SupervisorReadback {
  readonly schema: "generatedart.supervisor-readback/v1";
  readonly wallMs: number;
  readonly sampledRssBytes: number | null;
  readonly exit: number;
}

export interface ShutdownReport {
  readonly teardown: "confirmed_stopped" | "unconfirmed";
  readonly supervisor: SupervisorReadback | null;
}

interface ExchangeResult extends ShutdownReport {
  readonly value: Reply;
}

/** Reads the supervisor-only channel. Worker stderr never reaches this pipe. */
export function readSupervisor(wire: Buffer, exit: number): SupervisorReadback | null {
  if (wire.length > RECEIPT_BYTES) return null;
  const count = (value: unknown) =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  try {
    const value = JSON.parse(wire.toString("utf8")) as Record<string, unknown> | null;
    if (
      !value ||
      Object.keys(value).length !== 4 ||
      value["schema"] !== "generatedart.supervisor-readback/v1" ||
      value["exit"] !== exit ||
      !count(value["wallMs"]) ||
      (value["sampledRssBytes"] !== null && !count(value["sampledRssBytes"]))
    )
      return null;
    return value as unknown as SupervisorReadback;
  } catch {
    return null;
  }
}

/** An incremental validator. Chunks are provisional until a terminal frame and wait status arrive. */
export class ReplyDecoder {
  readonly #call: Invocation;
  readonly #class: Complete["evidence_class"];
  readonly #preview: ((text: string) => boolean) | undefined;
  readonly #chunks: string[] = [];
  #tail = Buffer.alloc(0);
  #bytes = 0;
  #bad = false;
  #terminal: Reply | undefined;

  constructor(
    call: Invocation,
    evidenceClass: Complete["evidence_class"],
    preview?: (text: string) => boolean,
  ) {
    this.#call = call;
    this.#class = evidenceClass;
    this.#preview = preview;
  }

  push(part: Uint8Array): boolean {
    this.#bytes += part.length;
    if (this.#bad || this.#bytes > WIRE_BYTES) {
      this.#bad = true;
      return false;
    }
    const wire = Buffer.concat([this.#tail, part]);
    let start = 0;
    try {
      while (start < wire.length) {
        const end = wire.indexOf(10, start);
        if (end < 0) break;
        this.#frame(decode(wire.subarray(start, end + 1)));
        start = end + 1;
      }
      this.#tail = wire.subarray(start);
      this.#bad =
        this.#tail.length >= FRAME_BYTES || (this.#terminal !== undefined && this.#tail.length > 0);
    } catch {
      this.#bad = true;
    }
    return !this.#bad;
  }

  finish(): Reply {
    if (this.#bad || this.#tail.length > 0) return failed("invalid_frame");
    return this.#terminal ?? failed("worker_failure");
  }

  #frame(frame: Frame): void {
    const call = this.#call;
    if (frame.request_id !== call.request_id || this.#terminal !== undefined)
      throw new Error("frame_identity");
    if (frame.type === "chunk") {
      if (
        frame.sequence !== this.#chunks.length ||
        this.#chunks.length >= call.max_output_tokens + (this.#class === "observed" ? 1 : 0)
      )
        throw new Error("frame_sequence");
      this.#chunks.push(frame.text);
      if (this.#preview && !this.#preview(frame.text)) throw new Error("preview_ended");
    } else if (frame.type === "error") {
      this.#terminal = failed(frame.code);
    } else if (frame.type === "result") {
      const { input_tokens, output_tokens } = frame.usage;
      if (
        frame.evidence_class !== this.#class ||
        output_tokens === null ||
        (this.#class === "synthetic"
          ? output_tokens !== this.#chunks.length
          : output_tokens < 1 ||
            output_tokens > call.max_output_tokens ||
            this.#chunks.length === 0 ||
            this.#chunks.length > output_tokens + 1) ||
        input_tokens === null ||
        input_tokens + output_tokens > call.context_limit ||
        (frame.latency.first_token_ms !== null &&
          frame.latency.first_token_ms > frame.latency.elapsed_ms)
      )
        throw new Error("frame_budget");
      this.#terminal = { state: "result", chunks: this.#chunks, result: frame };
    } else throw new Error("frame_type");
  }
}

export function readReply(
  call: Invocation,
  wire: Uint8Array,
  evidenceClass: Complete["evidence_class"] = "synthetic",
): Reply {
  const receive = new ReplyDecoder(call, evidenceClass);
  receive.push(wire);
  return receive.finish();
}

export function exchange(
  executables: Executables,
  call: Invocation,
  signal: AbortSignal,
  evidenceClass: Complete["evidence_class"] = "synthetic",
  preview?: (text: string) => boolean,
) {
  const wire = encode(call);
  return new Promise<ExchangeResult>((resolve) => {
    if (signal.aborted) {
      resolve({ value: failed("cancelled"), teardown: "confirmed_stopped", supervisor: null });
      return;
    }
    const child = spawn(
      executables.supervisor,
      [executables.python, executables.worker, ...(executables.args ?? [])],
      {
        env: {},
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let started = false;
    const receive = new ReplyDecoder(call, evidenceClass, preview);
    const metadata: Buffer[] = [];
    let metadataBytes = 0;
    const cancel = () => child.stdin.end();
    signal.addEventListener("abort", cancel, { once: true });
    child.on("spawn", () => {
      started = true;
    });
    child.stdin.on("error", () => undefined);
    child.on("error", () => undefined);
    child.stdout.on("data", (chunk: Buffer) => {
      if (!receive.push(chunk)) cancel();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      metadataBytes += chunk.length;
      if (metadataBytes > RECEIPT_BYTES) cancel();
      else metadata.push(chunk);
    });
    child.once("close", (status) => {
      signal.removeEventListener("abort", cancel);
      const reportedStopped = status === 0 || status === 70 || status === 71 || status === 72;
      const teardown = !started || reportedStopped ? "confirmed_stopped" : "unconfirmed";
      const supervisor =
        status !== null && metadataBytes <= RECEIPT_BYTES
          ? readSupervisor(Buffer.concat(metadata), status)
          : null;
      const value = signal.aborted
        ? failed("cancelled")
        : status === 0
          ? receive.finish()
          : failed(status === 70 ? "unavailable" : status === 72 ? "deadline" : "worker_failure");
      resolve({ value, teardown, supervisor });
    });
    child.stdin.write(wire);
  });
}
