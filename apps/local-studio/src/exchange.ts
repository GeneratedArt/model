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

export function readReply(
  call: Invocation,
  wire: Uint8Array,
  evidenceClass: Complete["evidence_class"] = "synthetic",
): Reply {
  const buffer = Buffer.from(wire.buffer, wire.byteOffset, wire.byteLength);
  const chunks: string[] = [];
  let terminal: Reply | undefined;
  let start = 0;
  try {
    while (start < wire.length) {
      const end = buffer.indexOf(10, start);
      if (end < 0 || terminal !== undefined) return failed("invalid_frame");
      const frame = decode(wire.subarray(start, end + 1));
      if (frame.request_id !== call.request_id) return failed("invalid_frame");
      if (frame.type === "chunk") {
        if (
          frame.sequence !== chunks.length ||
          chunks.length >= call.max_output_tokens + (evidenceClass === "observed" ? 1 : 0)
        )
          return failed("invalid_frame");
        chunks.push(frame.text);
      } else if (frame.type === "result") {
        const { input_tokens, output_tokens } = frame.usage;
        if (
          frame.evidence_class !== evidenceClass ||
          output_tokens === null ||
          (evidenceClass === "synthetic"
            ? output_tokens !== chunks.length
            : output_tokens < 1 ||
              output_tokens > call.max_output_tokens ||
              chunks.length === 0 ||
              chunks.length > output_tokens + 1) ||
          input_tokens === null ||
          input_tokens + output_tokens > call.context_limit ||
          (frame.latency.first_token_ms !== null &&
            frame.latency.first_token_ms > frame.latency.elapsed_ms)
        )
          return failed("invalid_frame");
        terminal = { state: "result", chunks, result: frame };
      } else if (frame.type === "error") {
        terminal = failed(frame.code);
      } else return failed("invalid_frame");
      start = end + 1;
    }
  } catch {
    return failed("invalid_frame");
  }
  return terminal ?? failed("worker_failure");
}

export function exchange(
  executables: Executables,
  call: Invocation,
  signal: AbortSignal,
  evidenceClass: Complete["evidence_class"] = "synthetic",
) {
  const wire = encode(call);
  return new Promise<{
    value: Reply;
    teardown: "confirmed_stopped" | "unconfirmed";
  }>((resolve) => {
    if (signal.aborted) {
      resolve({ value: failed("cancelled"), teardown: "confirmed_stopped" });
      return;
    }
    const child = spawn(
      executables.supervisor,
      [executables.python, executables.worker, ...(executables.args ?? [])],
      {
        env: {},
        stdio: ["pipe", "pipe", "ignore"],
      },
    );
    let started = false;
    let oversized = false;
    let length = 0;
    const blocks: Buffer[] = [];
    const cancel = () => child.stdin.end();
    signal.addEventListener("abort", cancel, { once: true });
    child.on("spawn", () => {
      started = true;
    });
    child.stdin.on("error", () => undefined);
    child.on("error", () => undefined);
    child.stdout.on("data", (chunk: Buffer) => {
      if (oversized) return;
      length += chunk.length;
      if (length > 256 * 1024) {
        oversized = true;
        cancel();
      } else blocks.push(chunk);
    });
    child.once("close", (status) => {
      signal.removeEventListener("abort", cancel);
      const reportedStopped = status === 0 || status === 70 || status === 71 || status === 72;
      const teardown = !started || reportedStopped ? "confirmed_stopped" : "unconfirmed";
      const value = oversized
        ? failed("invalid_frame")
        : signal.aborted
          ? failed("cancelled")
          : status === 0
            ? readReply(call, Buffer.concat(blocks), evidenceClass)
            : failed(status === 70 ? "unavailable" : status === 72 ? "deadline" : "worker_failure");
      resolve({ value, teardown });
    });
    child.stdin.write(wire);
  });
}
