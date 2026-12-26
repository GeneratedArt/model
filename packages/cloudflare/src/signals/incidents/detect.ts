import type { Sha256 } from "@generatedart/contracts";
import {
  compareText,
  freshness,
  incidentFingerprint,
  METRICS,
  parseIncident,
  reconcile,
  signalDigest,
  toMs,
  type Incident,
  type MetricKind,
  type Signal,
  type Window,
} from "../contracts/index.ts";

interface Trend {
  /** Windows of one block. */
  readonly size: number;
  readonly arrived: MetricKind;
  readonly finished: MetricKind;
  /**
   * A rise counts only while less than this share of what arrived was finished. Any busy queue
   * rises for a while by chance, and a smaller shortfall shows as delay.
   */
  readonly share: number;
}

/** Opens at one level and closes at a lower one, so that a value in between changes nothing. */
export interface DetectionRule {
  /** The condition, for example `queue_dead_letters`. */
  readonly id: string;
  readonly kind: MetricKind;
  /** Divide by this metric of the same window. Null compares the value itself. */
  readonly per: MetricKind | null;
  /**
   * Work that has to be finished in the same window before a good value means anything. A
   * consumer that is down gives up on no messages either.
   */
  readonly activity: MetricKind | null;
  /**
   * Work that can wait. Only a window in which all of it was zero had nothing to do. It then
   * counts for nothing and interrupts nothing. Empty when that does not apply.
   */
  readonly demand: readonly MetricKind[];
  /** While this is above zero, the value counts as zero. */
  readonly unless: MetricKind | null;
  /** Smallest divisor that says anything, or for a trend the fewest arrivals in its blocks. */
  readonly minEvents: number;
  readonly open: number;
  readonly close: number;
  /** Windows in a row, not counting those in which there was nothing to do. */
  readonly openAfter: number;
  readonly closeAfter: number;
  /**
   * Compares the level over three blocks of windows instead of one window. The value is
   * then how far the lowest level rose from block to block, and it is negative when the level is
   * zero, fell below the first block, or stays while as much is finished as arrives. Null: the value of the window.
   */
  readonly trend: Trend | null;
  /**
   * Windows further apart than this do not open an incident together. The time that the later
   * messages had waited does not count. Null: any distance.
   */
  readonly maxIdleMs: number | null;
  /** Older than this, the newest sample says nothing about now. */
  readonly maxAgeMs: number;
  /** Windows must touch to count as in a row. False for events such as builds. */
  readonly contiguous: boolean;
}

const HOUR = 3_600_000;
const series = {
  per: null,
  activity: null,
  demand: [],
  unless: null,
  minEvents: 0,
  trend: null,
  maxIdleMs: null,
  maxAgeMs: HOUR,
  contiguous: true,
} as const;
const queue = {
  ...series,
  activity: "queue.consumed",
  demand: ["queue.written", "queue.backlog"],
} as const;

export const DEFAULT_RULES: readonly DetectionRule[] = [
  {
    ...queue,
    ...{ id: "queue_dead_letters", kind: "queue.dead_lettered" },
    ...{ open: 1, close: 0, openAfter: 1, closeAfter: 3 },
  },
  {
    ...queue,
    ...{ id: "queue_delay", kind: "queue.lag", maxIdleMs: 10 * 60_000 },
    ...{ open: 60_000, close: 15_000, openAfter: 2, closeAfter: 3 },
  },
  {
    // Messages wait and none is finished.
    ...{ ...queue, activity: null, unless: "queue.consumed" },
    ...{ id: "queue_stalled", kind: "queue.backlog" },
    ...{ open: 1, close: 0, openAfter: 5, closeAfter: 3 },
  },
  {
    // Messages are finished, but far more arrive.
    ...{ ...queue, activity: null, unless: "queue.consumed" },
    trend: { size: 5, arrived: "queue.written", finished: "queue.consumed", share: 0.5 },
    minEvents: 15,
    ...{ id: "queue_growing", kind: "queue.backlog" },
    ...{ open: 5, close: -1, openAfter: 5, closeAfter: 3 },
  },
  {
    ...series,
    ...{ id: "worker_error_rate", kind: "worker.errors", per: "worker.requests", minEvents: 20 },
    ...{ open: 0.05, close: 0.01, openAfter: 2, closeAfter: 3 },
  },
  {
    ...series,
    ...{ id: "build_failure", kind: "ci.job_failed", contiguous: false, maxAgeMs: 24 * HOUR },
    ...{ open: 1, close: 0, openAfter: 1, closeAfter: 1 },
  },
];

function checkRule(rule: DetectionRule): void {
  const whole = [rule.openAfter, rule.closeAfter].every((n) => Number.isSafeInteger(n) && n >= 1);
  const isTrend =
    rule.trend === null || (Number.isSafeInteger(rule.trend.size) && rule.trend.size >= 2);
  if (!whole || !isTrend || !(rule.close < rule.open) || !(rule.maxAgeMs > 0)) {
    throw new TypeError(`detection rule ${rule.id} is not usable`);
  }
}

interface Sample {
  readonly start: string;
  readonly end: string;
  /** Null when this window says nothing. */
  readonly value: number | null;
  /**
   * For a window that says nothing: what it leaves alone. `always` when there was nothing to do.
   * `opening` when work was waiting and none was finished: that is no reason to forget the trouble
   * before it, and no part of a recovery either.
   */
  readonly skip: "no" | "opening" | "always";
  /** Everything of the window was seen. Only such a sample can close an incident. */
  readonly verified: boolean;
  readonly evidence: readonly Signal[];
  /** Where the trouble began, when that is before this window. */
  readonly lead?: { readonly since: Window; readonly evidence: readonly Signal[] };
}

type Beside = (kind: MetricKind | null) => Signal | undefined;

// The provider sends no row for a minute in which a queue did nothing.
const isZero = (one: Signal | undefined): boolean =>
  one?.coverage.reason === "no_rows" || (one?.coverage.state === "complete" && one.value === 0);
const known = (one: Signal | undefined): number | null =>
  one?.coverage.state === "complete" ? one.value : null;
const countOf = (one: Signal | undefined): number | null => (isZero(one) ? 0 : known(one));
const isIdleIn = (rule: DetectionRule, beside: Beside): boolean =>
  rule.demand.length > 0 && rule.demand.every((kind) => isZero(beside(kind)));

/**
 * At least as much was finished as arrived, so nothing new is left waiting. The provider has no row
 * for arrivals of zero, and a lost row looks the same, so this needs arrivals that were reported.
 */
function keptUp(beside: Beside): boolean {
  const [come, gone] = [known(beside("queue.written")), known(beside("queue.consumed"))];
  return come !== null && gone !== null && come > 0 && gone >= come;
}

/** The level when it is known. No row means zero only if there was no work or it was all done. */
function levelOf(rule: DetectionRule, signal: Signal, beside: Beside): number | null {
  if (signal.coverage.state === "complete") return signal.value;
  if (signal.coverage.reason !== "no_rows") return null;
  // A window in which something was finished was not idle, whatever other rows are missing.
  const hasWorked = (beside(rule.unless)?.value ?? 0) > 0;
  return (hasWorked ? keptUp(beside) : isIdleIn(rule, beside)) ? 0 : null;
}

/**
 * What must have arrived in a window without a row for arrivals, from the backlog before and after
 * it and what was finished. Null when the backlogs do not say.
 */
function impliedArrivals(before: Signal | undefined, after: Signal, gone: number): number | null {
  if (before?.windowEnd !== after.windowStart) return null;
  const [from, to] = [known(before), known(after)];
  return from === null || to === null ? null : Math.max(0, to - from + gone);
}

/** One sample for each window, from the levels of the three blocks that end with it. */
function toTrend(
  rule: DetectionRule,
  { size, arrived, finished, share }: Trend,
  signals: readonly Signal[],
  besideOf: (signal: Signal) => Beside,
  now: number,
): Sample[] {
  const levels = signals.map((signal) => ({
    signal,
    end: toMs(signal.windowEnd),
    level:
      freshness(signal, now, rule.maxAgeMs) === "from_future"
        ? null
        : levelOf(rule, signal, besideOf(signal)),
  }));
  return levels.map(({ signal, end, level }, index): Sample => {
    const beside = besideOf(signal);
    const done = beside(rule.unless);
    const base = {
      ...{ start: signal.windowStart, end: signal.windowEnd },
      evidence: done === undefined ? [signal] : [signal, done],
    };
    if (level === null) {
      const skip = signal.coverage.reason === "no_rows" ? "opening" : "no";
      return { ...base, value: null, skip, verified: false };
    }
    if (level === 0) {
      return signal.value === null && isIdleIn(rule, beside)
        ? { ...base, value: null, skip: "always", verified: false }
        : { ...base, value: -1, skip: "no", verified: true };
    }
    const block = size * (end - toMs(signal.windowStart));
    const oldest = Math.max(0, index + 1 - 3 * size);
    const recent = levels.slice(oldest, index + 1);
    const [first = [], second = [], third = []] = [3, 2, 1].map((back) =>
      recent.flatMap((one) =>
        one.level !== null && one.end > end - back * block && one.end <= end - (back - 1) * block
          ? [{ ...one, level: one.level }]
          : [],
      ),
    );
    if ([first, second, third].some((part) => part.length < Math.floor(size / 2))) {
      return { ...base, value: null, skip: "no", verified: false };
    }
    const lowest = (part: typeof first) => Math.min(...part.map((one) => one.level));
    const [a, b, c] = [lowest(first), lowest(second), lowest(third)];
    let [come, gone] = [0, 0];
    // A recovery needs more: arrivals that were reported, or that follow from the backlog.
    let [seenCome, seenGone] = [0, 0];
    // The backlog of a window is its average, so part of what arrives shows one window later.
    let ahead = 0;
    // One window more, only to know what it leaves for the first.
    for (let at = Math.max(0, oldest - 1); at <= index; at += 1) {
      const one = (levels[at] as (typeof levels)[number]).signal;
      const [more, less] = [arrived, finished].map((kind) => countOf(besideOf(one)(kind)));
      const late = ahead;
      ahead = 0;
      // Only windows in which both are known can be compared.
      if (more == null || less == null) continue;
      const implied = impliedArrivals(levels[at - 1]?.signal, one, less);
      if (implied !== null) ahead = Math.max(0, more - implied);
      if (at < oldest) continue;
      come += more;
      gone += less;
      const real = more > 0 ? more : implied === null ? null : Math.max(0, implied - late);
      if (real === null) continue;
      seenCome += real;
      seenGone += less;
    }
    if (a < b && b < c && come >= rule.minEvents && gone < come * share) {
      const from = first.findLast((one) => one.level === a)?.end ?? end;
      const lead = recent.filter((one) => one.end > from).map((one) => one.signal);
      const since = lead[0] ?? signal;
      return {
        ...{ ...base, value: c - a, skip: "no", verified: true },
        lead: {
          since: { start: since.windowStart, end: since.windowEnd },
          evidence: lead.slice(0, -1),
        },
      };
    }
    const reported = (part: typeof first) =>
      part.filter((one) => one.signal.value !== null).map((one) => one.level);
    const [before, after] = [reported(first), reported(third)];
    if (Math.min(before.length, after.length) < Math.floor(size / 2)) {
      return { ...base, value: 0, skip: "no", verified: true };
    }
    const hasFallen = Math.max(...after) < Math.min(...before);
    // Or the queue keeps up again, although the old backlog still waits.
    const keepsUp =
      Math.min(...after) <= Math.min(...before) && seenGone > 0 && seenGone >= seenCome;
    return { ...base, value: hasFallen || keepsUp ? -1 : 0, skip: "no", verified: true };
  });
}

/** `before` is the signal of the window before this one. */
function toSample(
  rule: DetectionRule,
  signal: Signal,
  before: Signal | undefined,
  beside: Beside,
  now: number,
): Sample {
  const base = { start: signal.windowStart, end: signal.windowEnd };
  const nothing: Sample = {
    ...{ ...base, value: null, skip: "no", verified: false, evidence: [signal] },
  };
  if (freshness(signal, now, rule.maxAgeMs) === "from_future") return nothing;
  const isIdle = isIdleIn(rule, beside);
  const noneFinished = isZero(beside(rule.activity ?? rule.unless));
  const unproven = isIdle ? "always" : noneFinished ? "opening" : "no";
  const other = beside(rule.unless);
  // Work was finished, whatever is known about the rest.
  if (other?.value != null && other.value > 0) {
    // It proves that work is done, but no recovery while still more is waiting than before, or
    // while that is not known.
    const isRising =
      signal.value === null ? !keptUp(beside) : signal.value > (before?.value ?? Infinity);
    const verified = other.coverage.state === "complete" && !isRising;
    return { ...nothing, value: 0, verified, evidence: [signal, other] };
  }
  if (signal.value === null) {
    return { ...nothing, skip: signal.coverage.reason === "no_rows" ? unproven : "no" };
  }
  const complete = signal.coverage.state === "complete";
  const divisor = beside(rule.per);
  if (rule.per === null) {
    const active = beside(rule.activity);
    if (rule.activity !== null && signal.value < rule.open) {
      const hasWorked = active?.coverage.state === "complete" && (active.value ?? 0) > 0;
      if (!hasWorked) return { ...nothing, skip: complete && isZero(active) ? unproven : "no" };
    }
    if (rule.unless !== null && signal.value > 0) {
      // Something waits, and the provider has no row about work. That proves nothing, but it is
      // what a quiet queue looks like between two messages, so it does not interrupt the count.
      if (complete && other?.coverage.reason === "no_rows") return { ...nothing, skip: "opening" };
      if (other?.value == null || other.coverage.state !== "complete") return nothing;
      return complete
        ? { ...nothing, value: signal.value, verified: true, evidence: [signal, other] }
        : nothing;
    }
    // Part of a count is a lower bound and can prove trouble. Part of an average proves nothing.
    const usable = complete || METRICS[signal.kind].combine === "sum";
    return usable ? { ...nothing, value: signal.value, verified: complete } : nothing;
  }
  if (
    !complete ||
    divisor?.value == null ||
    divisor.coverage.state !== "complete" ||
    divisor.value <= 0 ||
    divisor.value < rule.minEvents
  ) {
    return nothing;
  }
  return {
    ...nothing,
    value: signal.value / divisor.value,
    verified: true,
    evidence: [signal, divisor],
  };
}

/** An incident and the first window in which it was seen. */
export interface Detected {
  readonly incident: Incident;
  readonly onset: Window;
  /** Whether good samples ended it. The status can be `unverified` again once they are old. */
  readonly ended: boolean;
  /** What the incident rests on. `incident.signals` names these, or the first and last of them. */
  readonly evidence: readonly Signal[];
}

interface Open {
  readonly onset: Window;
  lastSeen: string;
  closed: boolean;
  readonly evidence: Signal[];
}

/**
 * Replays the samples in order. It keeps no state, so the same input gives the same incidents,
 * and an alert that is delivered twice is one incident. All signals belong to one scope.
 */
export function detect(
  systemAlias: string,
  input: readonly Signal[],
  now: number,
  rules: readonly DetectionRule[] = DEFAULT_RULES,
): Detected[] {
  const signals = reconcile(input);
  const found: Detected[] = [];
  for (const rule of rules) {
    checkRule(rule);
    const scopes = new Map<string, Signal[]>();
    const byWindow = new Map<string, Signal>();
    const scopeOf = (s: Signal) => [s.project, s.environment, s.origin, s.scopeAlias].join("|");
    for (const signal of signals) {
      const scope = scopeOf(signal);
      byWindow.set([scope, signal.windowStart, signal.windowEnd, signal.kind].join("|"), signal);
      if (signal.kind !== rule.kind) continue;
      const list = scopes.get(scope);
      if (list === undefined) scopes.set(scope, [signal]);
      else list.push(signal);
    }
    for (const [scope, list] of [...scopes].sort(([a], [b]) => compareText(a, b))) {
      list.sort(
        (a, b) =>
          compareText(a.windowEnd, b.windowEnd) || compareText(a.windowStart, b.windowStart),
      );
      const besideOf =
        (s: Signal): Beside =>
        (kind) =>
          byWindow.get([scope, s.windowStart, s.windowEnd, kind].join("|"));
      const samples =
        rule.trend === null
          ? list.map((s, index) => toSample(rule, s, list[index - 1], besideOf(s), now))
          : toTrend(rule, rule.trend, list, besideOf, now);
      found.push(...replay(systemAlias, rule, samples, list[0] as Signal, now));
    }
  }
  return found.sort(
    (a, b) =>
      compareText(a.incident.firstSeen, b.incident.firstSeen) ||
      compareText(a.incident.fingerprint, b.incident.fingerprint),
  );
}

/** Signals that an incident names. A digest has 71 characters, and a report has to stay small. */
const MAX_NAMED = 1000;

function replay(
  systemAlias: string,
  rule: DetectionRule,
  samples: readonly Sample[],
  { project, environment, scopeAlias }: Signal,
  now: number,
): Detected[] {
  const incidents: Open[] = [];
  let current: Open | null = null;
  /** Samples in a row that would open or, when open, close. */
  let run: Sample[] = [];
  let previousEnd: string | null = null;
  let newest: Sample | null = null;
  const keep = (open: Open, list: readonly Sample[]) => {
    for (const { evidence } of list) open.evidence.push(...evidence);
  };
  for (const sample of samples) {
    if (rule.contiguous && previousEnd !== null && previousEnd !== sample.start) run = [];
    previousEnd = sample.end;
    if (sample.value === null) {
      // A gap interrupts both counts. It neither proves trouble nor its end.
      if (sample.skip === "no" || (sample.skip === "opening" && current !== null)) run = [];
      continue;
    }
    newest = sample;
    if (current === null) {
      if (sample.value < rule.open) {
        run = [];
        continue;
      }
      const before = run.at(-1);
      const waited = METRICS[rule.kind].unit === "milliseconds" ? sample.value : 0;
      if (
        rule.maxIdleMs !== null &&
        before !== undefined &&
        toMs(sample.start) - waited - toMs(before.end) > rule.maxIdleMs
      ) {
        run = [];
      }
      run.push(sample);
      const [first] = run;
      if (run.length < rule.openAfter || first === undefined) continue;
      current = {
        onset: first.lead?.since ?? { start: first.start, end: first.end },
        ...{ lastSeen: sample.end, closed: false, evidence: [] },
      };
      incidents.push(current);
      current.evidence.push(...(first.lead?.evidence ?? []));
      keep(current, run);
      run = [];
    } else if (sample.value > rule.close) {
      current.lastSeen = sample.end;
      keep(current, [sample]);
      run = [];
    } else if (sample.verified) {
      run.push(sample);
      if (run.length < rule.closeAfter) continue;
      keep(current, run);
      current.closed = true;
      current = null;
      run = [];
    } else {
      run = [];
    }
  }
  const last = incidents.at(-1);
  // `samples` ends with a gap, or the newest value is old: nobody knows how it is now.
  const blind =
    newest === null || now - toMs(newest.end) > rule.maxAgeMs || samples.at(-1)?.value === null;
  let revivedFrom: Sha256 | null = null;
  return incidents.map((open): Detected => {
    const identity = {
      ...{ project, environment, scopeAlias: systemAlias },
      ...{ condition: rule.id, affectedAliases: [scopeAlias] },
      firstSeen: open.onset.start,
    };
    const evidence = open.evidence.slice(-5000);
    // How it began and how it goes now. `evidence` still has the rest.
    const named =
      evidence.length > MAX_NAMED
        ? [...evidence.slice(0, 100), ...evidence.slice(100 - MAX_NAMED)]
        : evidence;
    const stale = open === last && newest !== null && now - toMs(newest.end) > rule.maxAgeMs;
    const incident = parseIncident({
      ...identity,
      version: 1,
      fingerprint: incidentFingerprint(identity),
      lastSeen: open.lastSeen,
      status: open.closed ? (stale ? "unverified" : "recovered") : blind ? "unverified" : "open",
      signals: named.map(signalDigest),
      hypotheses: [],
      revivedFrom,
      evidenceClass: evidence.some((s) => s.evidenceClass === "synthetic")
        ? "synthetic"
        : "observed",
    });
    revivedFrom = incident.fingerprint;
    return { incident, onset: open.onset, ended: open.closed, evidence };
  });
}
