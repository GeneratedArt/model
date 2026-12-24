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
  /** Smallest divisor that says anything. */
  readonly minEvents: number;
  readonly open: number;
  readonly close: number;
  /** Windows in a row, not counting those in which there was nothing to do. */
  readonly openAfter: number;
  readonly closeAfter: number;
  /** Windows further apart than this do not open an incident together. Null: any distance. */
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
  if (!whole || !(rule.close < rule.open) || !(rule.maxAgeMs > 0)) {
    throw new TypeError(`detection rule ${rule.id} is not usable`);
  }
}

interface Sample {
  readonly start: string;
  readonly end: string;
  /** Null when this window says nothing. */
  readonly value: number | null;
  /** There was nothing to do, or no row about it. It says and interrupts nothing. */
  readonly isIdle: boolean;
  /** Everything of the window was seen. Only such a sample can close an incident. */
  readonly verified: boolean;
  readonly evidence: readonly Signal[];
}

type Beside = (kind: MetricKind | null) => Signal | undefined;

function toSample(rule: DetectionRule, signal: Signal, beside: Beside, now: number): Sample {
  const base = { start: signal.windowStart, end: signal.windowEnd };
  const nothing: Sample = {
    ...{ ...base, value: null, isIdle: false, verified: false, evidence: [signal] },
  };
  if (freshness(signal, now, rule.maxAgeMs) === "from_future") return nothing;
  // The provider sends no row for a minute in which a queue did nothing.
  const isZero = (one: Signal | undefined) =>
    one?.coverage.reason === "no_rows" || (one?.coverage.state === "complete" && one.value === 0);
  const isIdle = rule.demand.length > 0 && rule.demand.every((kind) => isZero(beside(kind)));
  const other = beside(rule.unless);
  // Work was finished, whatever is known about the rest.
  if (other?.value != null && other.value > 0) {
    const verified = other.coverage.state === "complete";
    return { ...nothing, value: 0, verified, evidence: [signal, other] };
  }
  if (signal.value === null) {
    return { ...nothing, isIdle: isIdle && signal.coverage.reason === "no_rows" };
  }
  const complete = signal.coverage.state === "complete";
  const divisor = beside(rule.per);
  if (rule.per === null) {
    const active = beside(rule.activity);
    if (rule.activity !== null && signal.value < rule.open) {
      const hasWorked = active?.coverage.state === "complete" && (active.value ?? 0) > 0;
      if (!hasWorked) return { ...nothing, isIdle: isIdle && complete && isZero(active) };
    }
    if (rule.unless !== null && signal.value > 0) {
      // Something waits, and the provider has no row about work. That proves nothing, but it is
      // what a quiet queue looks like between two messages, so it does not interrupt either.
      if (complete && other?.coverage.reason === "no_rows") return { ...nothing, isIdle: true };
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
  /** The signals that `incident.signals` names. */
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
      const samples = list
        .map((s) =>
          toSample(
            rule,
            s,
            (kind) => byWindow.get([scope, s.windowStart, s.windowEnd, kind].join("|")),
            now,
          ),
        )
        .sort((a, b) => compareText(a.end, b.end) || compareText(a.start, b.start));
      found.push(...replay(systemAlias, rule, samples, list[0] as Signal, now));
    }
  }
  return found.sort(
    (a, b) =>
      compareText(a.incident.firstSeen, b.incident.firstSeen) ||
      compareText(a.incident.fingerprint, b.incident.fingerprint),
  );
}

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
      if (!sample.isIdle) run = [];
      continue;
    }
    newest = sample;
    if (current === null) {
      if (sample.value < rule.open) {
        run = [];
        continue;
      }
      const before = run.at(-1);
      if (
        rule.maxIdleMs !== null &&
        before !== undefined &&
        toMs(sample.start) - toMs(before.end) > rule.maxIdleMs
      ) {
        run = [];
      }
      run.push(sample);
      const [first] = run;
      if (run.length < rule.openAfter || first === undefined) continue;
      current = {
        onset: { start: first.start, end: first.end },
        ...{ lastSeen: sample.end, closed: false, evidence: [] },
      };
      incidents.push(current);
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
    const stale = open === last && newest !== null && now - toMs(newest.end) > rule.maxAgeMs;
    const incident = parseIncident({
      ...identity,
      version: 1,
      fingerprint: incidentFingerprint(identity),
      lastSeen: open.lastSeen,
      status: open.closed ? (stale ? "unverified" : "recovered") : blind ? "unverified" : "open",
      signals: evidence.map(signalDigest),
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
