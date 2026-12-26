import {
  compareText,
  HOUR,
  signalGaps,
  signalKey,
  toIso,
  toMs,
  type Change,
  type Incident,
  type Signal,
  type Window,
} from "../contracts/index.ts";
import type { Detected } from "./detect.ts";

/** One look at a system: what was asked, and what came back. */
export interface Read {
  readonly window: Window;
  readonly signals: readonly Signal[];
  readonly changes: readonly Change[];
  /** Sources that gave nothing at all, as `source: reason`. */
  readonly unread: readonly string[];
}

/** What is known around one incident. */
export interface View {
  readonly signals: readonly Signal[];
  readonly changes: readonly Change[];
  readonly gaps: readonly string[];
}

/** Kept before the oldest thing that is still needed. */
const KEEP_MS = 12 * HOUR;
/** More than this is not kept, whatever still needs it. */
const MAX_SIGNALS = 50_000;
const RANK = { complete: 2, partial: 1, none: 0 } as const;

const contains = (outer: Window, inner: Window): boolean =>
  outer.start <= inner.start && inner.end <= outer.end;
/** A later reading replaces an earlier one, unless it saw less. */
const isBetter = (a: Signal, b: Signal): boolean =>
  (RANK[a.coverage.state] - RANK[b.coverage.state] || compareText(a.observedAt, b.observedAt)) >= 0;
/** An incident reaches to the last sample that it was judged by. */
export const reachOf = ({ evidence, incident }: Detected): string =>
  evidence.reduce((end, { windowEnd }) => (windowEnd > end ? windowEnd : end), incident.lastSeen);

const placeOf = ({ condition, affectedAliases }: Incident): string =>
  [condition, ...affectedAliases].join("|");

/**
 * What was read of one system so far. Detection always replays all of it, so an incident depends
 * on what is known and not on the order or the size of the windows that were asked for.
 */
export class History {
  #signals = new Map<string, Signal>();
  #changes = new Map<string, Change>();
  #reads: Pick<Read, "window" | "unread">[] = [];
  #isCut = false;
  /** The latest incident of each condition whose readings are gone. */
  readonly #past = new Map<string, Incident>();

  add({ window, signals, changes, unread }: Read): void {
    // The new reading covers the holes of an earlier one, or has the same holes again.
    for (const [key, signal] of this.#signals) {
      const one = { start: signal.windowStart, end: signal.windowEnd };
      if (signal.value === null && contains(window, one)) this.#signals.delete(key);
    }
    for (const signal of signals) {
      const key = signalKey(signal);
      const known = this.#signals.get(key);
      if (known === undefined || isBetter(signal, known)) this.#signals.set(key, signal);
    }
    for (const change of changes) this.#changes.set(change.receiptRef, change);
    this.#reads = this.#reads.filter((read) => !contains(window, read.window));
    this.#reads.push({ window, unread });
  }

  /** Only of resources that the system still has. */
  signals(aliases: ReadonlySet<string>): Signal[] {
    return [...this.#signals.values()].filter(({ scopeAlias }) => aliases.has(scopeAlias));
  }

  /** Names the incident before this one, also when its readings are gone. */
  link(detected: Detected): Detected {
    const { incident } = detected;
    const past = this.#past.get(placeOf(incident));
    return incident.revivedFrom === null && past !== undefined && past.lastSeen < incident.firstSeen
      ? { ...detected, incident: { ...incident, revivedFrom: past.fingerprint } }
      : detected;
  }

  /** Everything from the windows that touch the incident, and what they did not show. */
  view(detected: Detected, aliases: ReadonlySet<string>): View {
    const { incident, ended, evidence } = detected;
    const reach = reachOf(detected);
    const reads = this.#reads
      .filter(({ window: w }) => w.end > incident.firstSeen && (!ended || w.start < reach))
      .sort((a, b) => compareText(a.window.start, b.window.start));
    const own = new Set(evidence);
    const signals = this.signals(aliases).filter(
      (s) =>
        own.has(s) ||
        reads.some(({ window }) => s.windowEnd > window.start && s.windowStart < window.end),
    );
    const gaps = new Set([...reads.flatMap(({ unread }) => unread), ...signalGaps(signals)]);
    let end = reads[0]?.window.end;
    for (const { window } of reads) {
      if (end !== undefined && window.start > end) gaps.add("history: not_read");
      if (end === undefined || window.end > end) end = window.end;
    }
    if (this.#isCut) gaps.add("history: truncated");
    const changes = [...this.#changes.values()].filter(({ alias }) => aliases.has(alias));
    return { signals, changes, gaps: [...gaps].sort(compareText) };
  }

  /** Forgets what is old, but never part of an incident: it would come back under another name. */
  trim(window: Window, all: readonly Detected[]): void {
    let cutoff = toIso(toMs(window.start) - KEEP_MS);
    const latest = [...all].sort((a, b) => compareText(b.incident.firstSeen, a.incident.firstSeen));
    for (let moved = true; moved;) {
      moved = false;
      for (const detected of latest) {
        const { firstSeen } = detected.incident;
        if (firstSeen < cutoff && (!detected.ended || reachOf(detected) > cutoff)) {
          cutoff = firstSeen;
          moved = true;
        }
      }
    }
    for (const detected of latest.reverse()) {
      const { incident } = detected;
      const place = placeOf(incident);
      const isGone = detected.ended && reachOf(detected) <= cutoff;
      if (isGone && incident.firstSeen > (this.#past.get(place)?.firstSeen ?? "")) {
        this.#past.set(place, incident);
      }
    }
    let kept = [...this.#signals].filter(([, { windowEnd }]) => windowEnd > cutoff);
    if (kept.length > MAX_SIGNALS) {
      kept = kept.sort(([, a], [, b]) => compareText(a.windowEnd, b.windowEnd)).slice(-MAX_SIGNALS);
      this.#isCut = true;
    }
    this.#signals = new Map(kept);
    this.#reads = this.#reads.filter((read) => read.window.end > cutoff);
  }
}
