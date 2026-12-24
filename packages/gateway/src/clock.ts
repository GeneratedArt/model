/** Monotonic time in milliseconds plus timers, injected so timing can be tested exactly. */
export interface Clock {
  now(): number;
  /** Runs `fn` after `ms`. Returns a function that cancels it. */
  after(ms: number, fn: () => void): () => void;
}

export const systemClock: Clock = {
  now: () => performance.now(),
  after: (ms, fn) => {
    const timer = setTimeout(fn, ms);
    return () => {
      clearTimeout(timer);
    };
  },
};

/** Time that moves only when driven. For tests and synthetic benchmarks, never measurement. */
export class VirtualClock implements Clock {
  #now = 0;
  #sequence = 0;
  #timers: { at: number; order: number; fn: () => void }[] = [];

  now(): number {
    return this.#now;
  }

  after(ms: number, fn: () => void): () => void {
    const timer = { at: this.#now + Math.max(0, ms), order: this.#sequence++, fn };
    this.#timers.push(timer);
    return () => {
      this.#timers = this.#timers.filter((other) => other !== timer);
    };
  }

  /**
   * Resolves with `promise`, jumping to the next timer whenever all pending work is waiting.
   * Work that waits on real I/O has no virtual timer and is reported as a deadlock.
   */
  async drive<T>(promise: Promise<T>): Promise<T> {
    const state = { settled: false };
    const done = () => {
      state.settled = true;
    };
    promise.then(done, done);
    for (;;) {
      await new Promise((resolve) => setImmediate(resolve));
      if (state.settled) return promise;
      this.#timers.sort((a, b) => a.at - b.at || a.order - b.order);
      const next = this.#timers.shift();
      if (next === undefined) throw new Error("virtual clock: work is waiting on nothing");
      this.#now = next.at;
      next.fn();
    }
  }
}
