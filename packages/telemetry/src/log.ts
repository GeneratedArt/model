import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { canonicalize } from "@generatedart/contracts";
import type { Period } from "./report.ts";
import { type Dimensions, isDay, type Sample, TelemetryError, validateSample } from "./sample.ts";

const DAY_FILE = /^\d{4}-\d{2}-\d{2}\.(jsonl|dropped)$/;

export interface Retention {
  /** Days to keep, counting the current one. */
  readonly days: number;
  /** Total size cap. New samples are dropped, and counted, once it is reached. */
  readonly maxBytes: number;
}

/** Local daily files with bounded age and size, applied on every write. Nothing is sent anywhere. */
export class TelemetryLog {
  readonly #dir: string;
  readonly #allowed: Dimensions;
  readonly #retention: Retention;
  readonly #today: () => string;

  constructor(
    dir: string,
    allowed: Dimensions,
    retention: Retention,
    today: () => string = () => new Date().toISOString().slice(0, 10),
  ) {
    if (!Number.isSafeInteger(retention.maxBytes) || retention.maxBytes < 0) {
      throw new TelemetryError("maxBytes", "the size cap must be a whole number of bytes");
    }
    if (!Number.isSafeInteger(retention.days) || retention.days < 1) {
      throw new TelemetryError("days", "retention must keep at least one day");
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.#dir = dir;
    this.#allowed = allowed;
    this.#retention = retention;
    this.#today = today;
  }

  #files(): string[] {
    return readdirSync(this.#dir)
      .filter((name) => DAY_FILE.test(name))
      .sort();
  }

  /** One byte per dropped sample, so an interrupted write cannot leave an unreadable count. */
  #drop(day: string): void {
    appendFileSync(join(this.#dir, `${day}.dropped`), "\n", { mode: 0o600 });
  }

  /** Returns false if the size cap dropped the sample. */
  append(sample: Sample): boolean {
    const line = `${canonicalize(validateSample(sample, this.#allowed))}\n`;
    this.#prune();
    const size = this.#files().reduce((n, name) => n + statSync(join(this.#dir, name)).size, 0);
    if (size + Buffer.byteLength(line) > this.#retention.maxBytes) {
      this.#drop(sample.day);
      return false;
    }
    appendFileSync(join(this.#dir, `${sample.day}.jsonl`), line, { mode: 0o600 });
    return true;
  }

  /** Deletes files older than the retention window and returns its first day. */
  #prune(): string {
    const today = this.#today();
    if (!isDay(today)) throw new TelemetryError("today", "not a calendar day");
    const cutoff = new Date(Date.parse(today) - (this.#retention.days - 1) * 86_400_000)
      .toISOString()
      .slice(0, 10);
    for (const name of this.#files()) {
      if (name.slice(0, 10) < cutoff) rmSync(join(this.#dir, name));
    }
    return cutoff;
  }

  /** Everything still kept, and the period it covers. Pass both to `report`. */
  read(): { samples: Sample[]; period: Period } {
    const from = this.#prune();
    const files = this.#files();
    const samples = files
      .filter((name) => name.endsWith(".jsonl"))
      .flatMap((name) =>
        readFileSync(join(this.#dir, name), "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => validateSample(JSON.parse(line), this.#allowed)),
      );
    const missingSamples = files
      .filter((name) => name.endsWith(".dropped"))
      .reduce((n, name) => n + statSync(join(this.#dir, name)).size, 0);
    return { samples, period: { from, missingSamples } };
  }
}
