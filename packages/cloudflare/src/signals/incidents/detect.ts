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
  /** Smallest divisor that says anything. */
  readonly minEvents: number;
  readonly open: number;
  readonly close: number;
  /** Windows in a row. */
  readonly openAfter: number;
  readonly closeAfter: number;
  /** Older than this, the newest sample says nothing about now. */
  readonly maxAgeMs: number;
  /** Windows must touch to count as in a row. False for events such as builds. */
  readonly contiguous: boolean;
}

const HOUR = 3_600_000;
const series = { per: null, minEvents: 0, maxAgeMs: HOUR, contiguous: true } as const;

export const DEFAULT_RULES: readonly DetectionRule[] = [
  {
    ...series,
    ...{ id: "queue_dead_letters", kind: "queue.dead_lettered" },
    ...{ open: 1, close: 0, openAfter: 1, closeAfter: 3 },
  },
  {
    ...series,
    ...{ id: "queue_delay", kind: "queue.lag" },
    ...{ open: 60_000, close: 15_000, openAfter: 2, closeAfter: 3 },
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
  /** Everything of the window was seen. Only such a sample can close an incident. */
  readonly verified: boolean;
  readonly evidence: readonly Signal[];
}

function toSample(rule: DetectionRule, signal: Signal, divisor: Signal | undefined, now: number) {
  const base = { start: signal.windowStart, end: signal.windowEnd };
  const nothing: Sample = { ...base, value: null, verified: false, evidence: [signal] };
  if (signal.value === null || freshness(signal, now, rule.maxAgeMs) === "from_future") {
    return nothing;
  }
  const complete = signal.coverage.state === "complete";
  if (rule.per === null) {
    // Part of a count is a lower bound and can prove trouble. Part of an average proves nothing.
    const usable = complete || METRICS[signal.kind].combine === "sum";
    return usable
      ? { ...base, value: signal.value, verified: complete, evidence: [signal] }
      : nothing;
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
    ...base,
    value: signal.value / divisor.value,
    verified: true,
    evidence: [signal, divisor],
  };
}

/** An incident and the first window in which it was seen. */
export interface Detected {
  readonly incident: Incident;
  readonly onset: Window;
  /** The signals that `incident.signals` names. */
  readonly evidence: readonly Signal[];
}

interface Open {
  readonly onset: Window;
  lastSeen: string;
  closed: boolean;
  readonly evidence: Map<Sha256, Signal>;
}

/**
 * Replays the samples in order. It keeps no state, so the same signals and the same time give
 * the same incidents, and an alert that is delivered twice is one incident.
 */
export function detect(
  input: readonly Signal[],
  now: number,
  rules: readonly DetectionRule[] = DEFAULT_RULES,
): Detected[] {
  const signals = reconcile(input);
  const found: Detected[] = [];
  for (const rule of rules) {
    checkRule(rule);
    const scopes = new Map<string, Signal[]>();
    const divisors = new Map<string, Signal>();
    const scopeOf = (s: Signal) => [s.project, s.environment, s.origin, s.scopeAlias].join("|");
    for (const signal of signals) {
      const scope = scopeOf(signal);
      if (signal.kind === rule.per) {
        divisors.set(`${scope}|${signal.windowStart}|${signal.windowEnd}`, signal);
      }
      if (signal.kind !== rule.kind) continue;
      const list = scopes.get(scope);
      if (list === undefined) scopes.set(scope, [signal]);
      else list.push(signal);
    }
    for (const [scope, list] of [...scopes].sort(([a], [b]) => compareText(a, b))) {
      const samples = list
        .map((s) =>
          toSample(rule, s, divisors.get(`${scope}|${s.windowStart}|${s.windowEnd}`), now),
        )
        .sort((a, b) => compareText(a.end, b.end) || compareText(a.start, b.start));
      found.push(...replay(rule, samples, list[0] as Signal, now));
    }
  }
  return found.sort(
    (a, b) =>
      compareText(a.incident.firstSeen, b.incident.firstSeen) ||
      compareText(a.incident.fingerprint, b.incident.fingerprint),
  );
}

function replay(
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
    for (const signal of list.flatMap(({ evidence }) => evidence)) {
      open.evidence.set(signalDigest(signal), signal);
    }
  };
  for (const sample of samples) {
    if (rule.contiguous && previousEnd !== null && previousEnd !== sample.start) run = [];
    previousEnd = sample.end;
    if (sample.value === null) {
      // A gap interrupts both counts. It neither proves trouble nor its end.
      run = [];
      continue;
    }
    newest = sample;
    if (current === null) {
      if (sample.value < rule.open) {
        run = [];
        continue;
      }
      run.push(sample);
      const [first] = run;
      if (run.length < rule.openAfter || first === undefined) continue;
      current = {
        onset: { start: first.start, end: first.end },
        ...{ lastSeen: sample.end, closed: false, evidence: new Map() },
      };
      keep(current, run);
      incidents.push(current);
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
      ...{ project, environment, condition: rule.id, affectedAliases: [scopeAlias] },
      firstSeen: open.onset.start,
    };
    const evidence = [...open.evidence].slice(0, 5000);
    const stale = open === last && newest !== null && now - toMs(newest.end) > rule.maxAgeMs;
    const incident = parseIncident({
      ...identity,
      version: 1,
      fingerprint: incidentFingerprint(identity),
      lastSeen: open.lastSeen,
      status: open.closed ? (stale ? "unverified" : "recovered") : blind ? "unverified" : "open",
      signals: evidence.map(([digest]) => digest),
      hypotheses: [],
      revivedFrom,
      evidenceClass: evidence.some(([, s]) => s.evidenceClass === "synthetic")
        ? "synthetic"
        : "observed",
    });
    revivedFrom = incident.fingerprint;
    return { incident, onset: open.onset, evidence: evidence.map(([, signal]) => signal) };
  });
}
