import { closeSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalize } from "@generatedart/contracts";
import { openDataDir, openPrivateFile } from "@generatedart/evidence-store";
import type { Period } from "./report.ts";
import { type Dimensions, isDay, type Sample, TelemetryError, validateSample } from "./sample.ts";

const DAY_FILE = /^\d{4}-\d{2}-\d{2}\.(jsonl|dropped)$/;

export interface Retention {
  /** Days to keep, counting the current one. */
  readonly days: number;
  /** Total size cap. New samples are dropped, and counted, once it is reached. */
  readonly maxBytes: number;
}

/** Starts a new line first if the last write was cut short, so it cannot spoil this one. */
function appendPrivate(path: string, line: string): void {
  const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
  const torn = size > 0 && readFileSync(path).at(-1) !== 0x0a;
  const fd = openPrivateFile(path, "a");
  try {
    writeFileSync(fd, torn ? `\n${line}` : line);
  } finally {
    closeSync(fd);
  }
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
    this.#dir = openDataDir(dir);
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
    appendPrivate(join(this.#dir, `${day}.dropped`), "\n");
  }

  /** Returns false if the size cap dropped the sample. */
  append(sample: Sample): boolean {
    const line = `${canonicalize(validateSample(sample, this.#allowed))}\n`;
    this.#prune();
    if (sample.day > this.#day()) {
      // Its file would outlive the retention window.
      throw new TelemetryError("day", "a sample cannot be from a later day");
    }
    const size = this.#files().reduce((n, name) => n + statSync(join(this.#dir, name)).size, 0);
    if (size + Buffer.byteLength(line) > this.#retention.maxBytes) {
      this.#drop(sample.day);
      return false;
    }
    appendPrivate(join(this.#dir, `${sample.day}.jsonl`), line);
    return true;
  }

  #day(): string {
    const today = this.#today();
    if (!isDay(today)) throw new TelemetryError("today", "not a calendar day");
    return today;
  }

  /** Deletes files older than the retention window and returns its first day. */
  #prune(): string {
    const cutoff = new Date(Date.parse(this.#day()) - (this.#retention.days - 1) * 86_400_000)
      .toISOString()
      .slice(0, 10);
    for (const name of this.#files()) {
      if (name.slice(0, 10) < cutoff) rmSync(join(this.#dir, name));
    }
    return cutoff;
  }

  /**
   * Everything still kept, and the period it covers. Pass both to `report`. A line cut short
   * by an interrupted write counts as a missing sample.
   */
  read(): { samples: Sample[]; period: Period } {
    const from = this.#prune();
    const files = this.#files();
    let torn = 0;
    const samples = files
      .filter((name) => name.endsWith(".jsonl"))
      .flatMap((name) =>
        readFileSync(join(this.#dir, name), "utf8")
          .split("\n")
          .filter(Boolean)
          .flatMap((line) => {
            let value: unknown;
            try {
              value = JSON.parse(line);
            } catch {
              torn++;
              return [];
            }
            return [validateSample(value, this.#allowed)];
          }),
      );
    const dropped = files
      .filter((name) => name.endsWith(".dropped"))
      .reduce((n, name) => n + statSync(join(this.#dir, name)).size, 0);
    return { samples, period: { from, missingSamples: dropped + torn } };
  }
}
