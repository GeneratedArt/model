import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { canonicalize } from "@generatedart/contracts";
import { type Dimensions, type Sample, TelemetryError, validateSample } from "./sample.ts";

const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

export interface Retention {
  /** Days to keep, counting the current one. */
  readonly days: number;
  /** Total size cap. New samples are dropped, and counted, once it is reached. */
  readonly maxBytes: number;
}

/** Local daily files with bounded age and size. Nothing is sent anywhere. */
export class TelemetryLog {
  readonly #dir: string;
  readonly #allowed: Dimensions;
  readonly #retention: Retention;
  /** Samples refused by the size cap since this object was created. */
  dropped = 0;

  constructor(dir: string, allowed: Dimensions, retention: Retention) {
    if (!Number.isSafeInteger(retention.days) || retention.days < 1) {
      throw new TelemetryError("days", "retention must keep at least one day");
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.#dir = dir;
    this.#allowed = allowed;
    this.#retention = retention;
  }

  #files(): string[] {
    return readdirSync(this.#dir)
      .filter((name) => DAY_FILE.test(name))
      .sort();
  }

  /** Returns false if the size cap dropped the sample. */
  append(sample: Sample): boolean {
    const line = `${canonicalize(validateSample(sample, this.#allowed))}\n`;
    const size = this.#files().reduce((n, name) => n + statSync(join(this.#dir, name)).size, 0);
    if (size + Buffer.byteLength(line) > this.#retention.maxBytes) {
      this.dropped++;
      return false;
    }
    appendFileSync(join(this.#dir, `${sample.day}.jsonl`), line, { mode: 0o600 });
    return true;
  }

  /** Deletes files older than the retention window. Returns how many. */
  prune(today: string): number {
    const cutoff = new Date(Date.parse(today) - (this.#retention.days - 1) * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const old = this.#files().filter((name) => name.slice(0, 10) < cutoff);
    for (const name of old) rmSync(join(this.#dir, name));
    return old.length;
  }

  read(): Sample[] {
    return this.#files().flatMap((name) =>
      readFileSync(join(this.#dir, name), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => validateSample(JSON.parse(line), this.#allowed)),
    );
  }
}
