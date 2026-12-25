import { isTimestamp } from "@generatedart/contracts";
import { compileSchema, ConnectorError, type Schema } from "../../core/contracts/index.ts";

export const MINUTE = 60_000;
/** Data younger than this may still change. The docs give no figure, so this is our margin. */
export const SETTLING_MS = 5 * MINUTE;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** Half-open and UTC: `start` is inside, `end` is not. */
export interface Window {
  readonly start: string;
  readonly end: string;
}

export const WINDOW_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["start", "end"],
  properties: { start: { type: "string" }, end: { type: "string" } },
} as const satisfies Schema;
const check = compileSchema<Window>(WINDOW_SCHEMA);

export const toMs = (timestamp: string): number => Date.parse(timestamp);
export const toIso = (ms: number): string => new Date(ms).toISOString();
export const windowOf = (startMs: number, endMs: number): Window => ({
  start: toIso(startMs),
  end: toIso(endMs),
});

export interface WindowRules {
  readonly maxMs: number;
  /** Both ends must fall on a multiple of this since 1970. */
  readonly alignMs?: number;
}

export function parseWindow(value: unknown, { maxMs, alignMs = 1 }: WindowRules): Window {
  const window = check(value);
  const refuse = (rule: string) => new ConnectorError("invalid_request", `/window: ${rule}`);
  if (!isTimestamp(window.start) || !isTimestamp(window.end)) throw refuse("not a UTC instant");
  const [start, end] = [toMs(window.start), toMs(window.end)];
  if (end <= start) throw refuse("the end is not after the start");
  if (end - start > maxMs) throw refuse("too long");
  if (start % alignMs !== 0 || end % alignMs !== 0) throw refuse("not on a bucket boundary");
  return window;
}

/** Consecutive parts of at most `stepMs`. The same input gives the same parts. */
export function splitWindow(window: Window, stepMs: number): Window[] {
  if (!Number.isSafeInteger(stepMs) || stepMs <= 0) throw new RangeError("step is not positive");
  const end = toMs(window.end);
  const parts: Window[] = [];
  for (let at = toMs(window.start); at < end; at += stepMs) {
    parts.push(windowOf(at, Math.min(at + stepMs, end)));
  }
  return parts;
}
