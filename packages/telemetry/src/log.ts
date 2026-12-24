import {
  closeSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { canonicalize } from "@generatedart/contracts";
import { openDataDir, openPrivateFile } from "@generatedart/evidence-store";
import type { GatewayEvent } from "@generatedart/gateway";
import type { Period } from "./report.ts";
import {
  type Dimensions,
  isDay,
  type JobContext,
  type Sample,
  sampleFromEvent,
  TelemetryError,
  validateSample,
} from "./sample.ts";

const DAY_FILE = /^\d{4}-\d{2}-\d{2}\.(jsonl|dropped)$/;

export interface Retention {
  /** Days to keep, counting the current one. */
  readonly days: number;
  /** Total size cap. New samples are dropped, and counted with one byte each, once it is reached. */
  readonly maxBytes: number;
}

/** Whether a file is missing its final newline. Reads one byte, because files grow all day. */
function isTorn(path: string): boolean {
  const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
  if (size === 0) return false;
  const fd = openSync(path, "r");
  try {
    const last = Buffer.alloc(1);
    readSync(fd, last, 0, 1, size - 1);
    return last[0] !== 0x0a;
  } finally {
    closeSync(fd);
  }
}

/** Starts a new line first if the last write was cut short, so it cannot spoil this one. */
function appendPrivate(path: string, line: string): void {
  const torn = isTorn(path);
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
  /** Samples lost because nothing could be written, not even that. */
  #unwritten = 0;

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

  /**
   * Stores the sample of a gateway event. Use this in `onEvent`, where the gateway ignores an
   * error. Returns false if the sample was lost, and counts it as missing. If nothing can be
   * written, that count lasts as long as this object, and no unit cost is reported for that time.
   */
  record(event: GatewayEvent, context: JobContext): boolean {
    try {
      return this.append(sampleFromEvent(event, context, this.#allowed));
    } catch {
      try {
        this.#drop(this.#day());
      } catch {
        this.#unwritten++;
      }
      return false;
    }
  }

  /** Returns false if it was not stored: past the retention window, or dropped by the size cap. */
  append(sample: Sample): boolean {
    const line = `${canonicalize(validateSample(sample, this.#allowed))}\n`;
    if (sample.day < this.#prune()) return false;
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
   * Everything still kept, and the period it covers. Pass both to `report`. A line that is not
   * a valid sample counts as missing: one cut short, or one whose workload, device, model or
   * reason is no longer declared.
   */
  read(): { samples: Sample[]; period: Period } {
    const from = this.#prune();
    const files = this.#files();
    let unreadable = 0;
    const samples = files
      .filter((name) => name.endsWith(".jsonl"))
      .flatMap((name) =>
        readFileSync(join(this.#dir, name), "utf8")
          .split("\n")
          .filter(Boolean)
          .flatMap((line) => {
            try {
              return [validateSample(JSON.parse(line), this.#allowed)];
            } catch (error) {
              if (!(error instanceof SyntaxError || error instanceof TelemetryError)) throw error;
              unreadable++;
              return [];
            }
          }),
      );
    const dropped = files
      .filter((name) => name.endsWith(".dropped"))
      .reduce((n, name) => n + statSync(join(this.#dir, name)).size, 0);
    return { samples, period: { from, missingSamples: dropped + unreadable + this.#unwritten } };
  }
}
