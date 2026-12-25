import { ConnectorError, type Clock } from "../contracts/index.ts";

/** Reads `Retry-After` as seconds or as an HTTP date. Null when it is absent or unusable. */
export function parseRetryAfter(value: string | undefined, now: number): number | null {
  const text = value?.trim() ?? "";
  if (/^\d{1,9}$/.test(text)) return Number(text) * 1000;
  if (!/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(text)) return null;
  const at = Date.parse(text);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

/** Between half of and the whole exponential step, so that clients do not return together. */
export const backoff = (attempt: number, random: () => number): number =>
  Math.min(500 * 2 ** (attempt - 1), 8000) * (0.5 + random() / 2);

/** Resolves after `ms`, or rejects as soon as `signal` aborts. */
export function sleep(clock: Clock, ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => {
      cancel();
      reject(new ConnectorError("cancelled", "stopped while waiting"));
    };
    const cancel = clock.after(ms, () => {
      signal.removeEventListener("abort", stop);
      resolve();
    });
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
}

interface Lane {
  running: number;
  readonly waiting: (() => void)[];
  /** No request leaves before this time. */
  blockedUntil: number;
}

/**
 * Limits how many requests run at once for one credential and scope, and makes all of them wait
 * when the provider asks one of them to.
 */
export class Pacer {
  readonly #lanes = new Map<string, Lane>();
  readonly #clock: Clock;
  readonly #width: number;

  constructor(clock: Clock, width: number) {
    this.#clock = clock;
    this.#width = width;
  }

  #lane(key: string): Lane {
    const lane = this.#lanes.get(key) ?? { running: 0, waiting: [], blockedUntil: 0 };
    this.#lanes.set(key, lane);
    return lane;
  }

  /** Waits for a turn. Returns a function that ends it. */
  async enter(key: string, signal: AbortSignal): Promise<() => void> {
    const lane = this.#lane(key);
    if (lane.running < this.#width) lane.running += 1;
    else {
      await new Promise<void>((resolve, reject) => {
        const turn = () => {
          signal.removeEventListener("abort", stop);
          resolve();
        };
        const stop = () => {
          lane.waiting.splice(lane.waiting.indexOf(turn), 1);
          reject(new ConnectorError("cancelled", "stopped while waiting"));
        };
        lane.waiting.push(turn);
        if (signal.aborted) stop();
        else signal.addEventListener("abort", stop, { once: true });
      });
    }
    let left = false;
    const leave = () => {
      if (left) return;
      left = true;
      // The turn passes to the next in line without ever being free.
      const next = lane.waiting.shift();
      if (next !== undefined) next();
      else if (--lane.running === 0 && lane.blockedUntil <= this.#clock.now()) {
        this.#lanes.delete(key);
      }
    };
    try {
      for (let wait = this.wait(key); wait > 0; wait = this.wait(key)) {
        await sleep(this.#clock, wait, signal);
      }
    } catch (error) {
      leave();
      throw error;
    }
    return leave;
  }

  block(key: string, ms: number): void {
    const lane = this.#lane(key);
    lane.blockedUntil = Math.max(lane.blockedUntil, this.#clock.now() + ms);
  }

  wait(key: string): number {
    return Math.max(0, (this.#lanes.get(key)?.blockedUntil ?? 0) - this.#clock.now());
  }
}
