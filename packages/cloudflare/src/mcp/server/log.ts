import type { Writable } from "node:stream";

export type LogEvent =
  | "started"
  | "stopped"
  | "launch_refused"
  | "call_turned_away"
  | "audit_unavailable"
  | "provider_ids_hidden"
  | "duplicate_request"
  | "protocol_error"
  | "stray_output"
  | "close_timed_out";

/** Reports that something happened. It never takes a message, because messages carry content. */
export type Log = (event: LogEvent, fields?: Readonly<Record<string, string | number>>) => void;

const SAFE = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/;

/** One JSON object per line. A text that is not a plain name is replaced by `withheld`. */
export const logTo =
  (stream: Pick<Writable, "write">, now: () => number): Log =>
  (event, fields = {}) => {
    const safe = Object.entries(fields).map(([key, value]) => [
      key,
      typeof value === "number" || SAFE.test(value) ? value : "withheld",
    ]);
    const at = new Date(now()).toISOString();
    const line: unknown = { at, event, ...Object.fromEntries(safe) };
    stream.write(`${JSON.stringify(line)}\n`);
  };
