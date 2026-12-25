import { type Clock, NoResponseError, type Random } from "./ports.ts";

interface Timer {
  readonly at: number;
  readonly order: number;
  readonly fire: () => void;
}

/**
 * Virtual time. In automatic mode the clock jumps to the next timer once no other work is ready,
 * so code that waits an hour finishes at once and parallel waits still overlap. In manual mode
 * only `advance` moves it.
 */
export class FakeClock implements Clock {
  readonly automatic: boolean;
  #now = 0;
  #order = 0;
  #timers: Timer[] = [];
  #scheduled = false;

  constructor(options: { readonly automatic?: boolean } = {}) {
    this.automatic = options.automatic ?? true;
  }

  now(): number {
    return this.#now;
  }

  get pending(): number {
    return this.#timers.length;
  }

  sleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
    if (!Number.isFinite(milliseconds) || milliseconds < 0) {
      return Promise.reject(new RangeError("sleep needs a finite duration of zero or more"));
    }
    return new Promise((resolve, reject) => {
      if (signal?.aborted === true) {
        reject(new NoResponseError("aborted"));
        return;
      }
      const cancel = (): void => {
        this.#timers = this.#timers.filter((timer) => timer !== entry);
        reject(new NoResponseError("aborted"));
      };
      const entry: Timer = {
        at: this.#now + milliseconds,
        order: this.#order++,
        fire: () => {
          signal?.removeEventListener("abort", cancel);
          resolve();
        },
      };
      signal?.addEventListener("abort", cancel, { once: true });
      this.#timers.push(entry);
      this.#schedule();
    });
  }

  /** An abort signal that fires after `milliseconds` of virtual time. */
  deadline(milliseconds: number): AbortSignal {
    const controller = new AbortController();
    void this.sleep(milliseconds).then(() => {
      controller.abort();
    });
    return controller.signal;
  }

  /** Move time forward, firing timers in order. Work they start runs before the next one fires. */
  async advance(milliseconds: number): Promise<void> {
    if (!Number.isFinite(milliseconds) || milliseconds < 0) {
      throw new RangeError("time only moves forward");
    }
    const target = this.#now + milliseconds;
    for (;;) {
      await idle();
      const next = this.#next();
      if (next === undefined || next.at > target) break;
      this.#fire(next);
    }
    this.#now = target;
    await idle();
  }

  #next(): Timer | undefined {
    return this.#timers.reduce<Timer | undefined>(
      (best, timer) =>
        best === undefined ||
        timer.at < best.at ||
        (timer.at === best.at && timer.order < best.order)
          ? timer
          : best,
      undefined,
    );
  }

  #fire(timer: Timer): void {
    this.#timers = this.#timers.filter((other) => other !== timer);
    this.#now = Math.max(this.#now, timer.at);
    timer.fire();
  }

  #schedule(): void {
    if (!this.automatic || this.#scheduled) return;
    this.#scheduled = true;
    void idle().then(() => {
      this.#scheduled = false;
      const next = this.#next();
      if (next !== undefined) this.#fire(next);
      if (this.#timers.length > 0) this.#schedule();
    });
  }
}

/** Let every promise that is ready run. Two turns cover work that itself waits for a turn. */
async function idle(): Promise<void> {
  for (let turn = 0; turn < 2; turn += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

/** A repeatable random source (mulberry32). The same seed always gives the same sequence. */
export function seededRandom(seed: number): Random {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}
