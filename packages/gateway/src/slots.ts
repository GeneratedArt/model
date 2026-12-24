import { GatewayError } from "./errors.ts";

/** Rejects with the signal's reason as soon as it aborts, even if `promise` never settles. */
export function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason as Error);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });
}

/** Limits concurrent work. Waiters are served in order and leave the queue when aborted. */
export class Slots {
  readonly #limit: number;
  readonly #maxQueue: number;
  #active = 0;
  #waiting: (() => void)[] = [];

  constructor(limit: number, maxQueue: number) {
    this.#limit = limit;
    this.#maxQueue = maxQueue;
  }

  async acquire(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted();
    if (this.#active < this.#limit) this.#active++;
    else {
      if (this.#waiting.length >= this.#maxQueue) {
        throw new GatewayError("overloaded", "queue_full");
      }
      let grant!: () => void;
      const granted = new Promise<void>((resolve) => {
        grant = resolve;
      });
      this.#waiting.push(grant);
      try {
        await untilAborted(granted, signal);
      } catch (error) {
        // If the slot was handed over in the same turn as the abort, pass it on.
        if (this.#waiting.includes(grant)) {
          this.#waiting = this.#waiting.filter((other) => other !== grant);
        } else this.#release();
        throw error;
      }
    }
    let released = false;
    return () => {
      if (!released) this.#release();
      released = true;
    };
  }

  #release(): void {
    const next = this.#waiting.shift();
    // The active count carries over to the next waiter.
    if (next === undefined) this.#active--;
    else next();
  }
}
