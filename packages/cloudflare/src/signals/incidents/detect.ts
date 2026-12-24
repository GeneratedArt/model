import type { Sha256 } from "@generatedart/contracts";
import {
  compareText,
  freshness,
  incidentFingerprint,
  METRICS,
  parseIncident,
  reconcile,
  signalDigest,
  signalKey,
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
const series = {
  per: null,
  activity: null,
  minEvents: 0,
  maxAgeMs: HOUR,
  contiguous: true,
} as const;

export const DEFAULT_RULES: readonly DetectionRule[] = [
  {
    ...series,
    ...{ id: "queue_dead_letters", kind: "queue.dead_lettered", activity: "queue.consumed" },
    ...{ open: 1, close: 0, openAfter: 1, closeAfter: 3 },
  },
  {
    ...series,
    ...{ id: "queue_delay", kind: "queue.lag", activity: "queue.consumed" },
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

type Beside = (kind: MetricKind | null) => Signal | undefined;

function toSample(rule: DetectionRule, signal: Signal, beside: Beside, now: number): Sample {
  const base = { start: signal.windowStart, end: signal.windowEnd };
  const nothing: Sample = { ...base, value: null, verified: false, evidence: [signal] };
  if (signal.value === null || freshness(signal, now, rule.maxAgeMs) === "from_future") {
    return nothing;
  }
  const complete = signal.coverage.state === "complete";
  const divisor = beside(rule.per);
  if (rule.per === null) {
    const active = beside(rule.activity);
    const worked =
      rule.activity === null ||
      (active !== undefined && active.coverage.state === "complete" && (active.value ?? 0) > 0);
    if (signal.value < rule.open && !worked) return nothing;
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
  /** Whether good samples ended it. The status can be `unverified` again once they are old. */
  readonly ended: boolean;
  /** The signals that `incident.signals` names. */
  readonly evidence: readonly Signal[];
}

interface Open {
  readonly onset: Window;
  /** The report of an earlier call that this one continues. */
  readonly known: Incident | null;
  lastSeen: string;
  closed: boolean;
  /** By signal key, so that reading a window again replaces what it said before. */
  readonly evidence: Map<string, Signal>;
}

/**
 * Replays the samples in order. It keeps no state, so the same input gives the same incidents,
 * and an alert that is delivered twice is one incident. `known` holds incidents of earlier calls.
 * One that goes on keeps its fingerprint, also when the window no longer shows how it began.
 */
export function detect(
  input: readonly Signal[],
  now: number,
  rules: readonly DetectionRule[] = DEFAULT_RULES,
  known: readonly Detected[] = [],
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
      const first = list[0] as Signal;
      const earlier = known
        .filter(
          ({ incident: i }) =>
            i.project === first.project &&
            i.environment === first.environment &&
            i.condition === rule.id &&
            i.affectedAliases.join() === first.scopeAlias,
        )
        .sort((a, b) => compareText(a.incident.firstSeen, b.incident.firstSeen));
      found.push(...replay(rule, samples, first, now, earlier));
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
  earlier: readonly Detected[],
): Detected[] {
  const incidents: Open[] = [];
  let current: Open | null = null;
  /** Samples in a row that would open or, when open, close. */
  let run: Sample[] = [];
  let previousEnd: string | null = null;
  let newest: Sample | null = null;
  const keep = (open: Open, list: readonly Sample[]) => {
    for (const signal of list.flatMap(({ evidence }) => evidence)) {
      open.evidence.set(signalKey(signal), signal);
    }
  };
  const resume = ({ incident, onset, evidence }: Detected): Open => {
    const open: Open = {
      ...{ onset, known: incident, lastSeen: incident.lastSeen, closed: false },
      evidence: new Map(evidence.map((signal) => [signalKey(signal), signal])),
    };
    incidents.push(open);
    return open;
  };
  const isUsed = ({ incident }: Detected) =>
    incidents.some((open) => open.known?.fingerprint === incident.fingerprint);
  for (const sample of samples) {
    if (current === null) {
      // It was never seen to end, so it is still open when this window begins.
      const before = earlier.filter(({ incident: i }) => i.firstSeen <= sample.start).at(-1);
      if (
        before !== undefined &&
        !before.ended &&
        before.incident.lastSeen <= sample.start &&
        !isUsed(before)
      ) {
        current = resume(before);
        run = [];
      }
    }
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
      const same = earlier.find(
        (one) =>
          one.incident.firstSeen <= first.start &&
          first.start <= one.incident.lastSeen &&
          !isUsed(one),
      );
      if (same === undefined) {
        current = {
          onset: { start: first.start, end: first.end },
          ...{ known: null, lastSeen: sample.end, closed: false, evidence: new Map() },
        };
        incidents.push(current);
      } else {
        current = resume(same);
        if (sample.end > current.lastSeen) current.lastSeen = sample.end;
      }
      keep(current, run);
      run = [];
    } else if (sample.value > rule.close) {
      if (sample.end > current.lastSeen) current.lastSeen = sample.end;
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
  let previous: Sha256 | null = null;
  return incidents.map((open): Detected => {
    const identity = {
      ...{ project, environment, condition: rule.id, affectedAliases: [scopeAlias] },
      firstSeen: open.known?.firstSeen ?? open.onset.start,
    };
    const evidence = [...open.evidence.values()].slice(-5000);
    const before = earlier.filter(({ incident: i }) => i.lastSeen < identity.firstSeen).at(-1);
    const revivedFrom =
      open.known === null
        ? (previous ?? before?.incident.fingerprint ?? null)
        : open.known.revivedFrom;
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
    previous = incident.fingerprint;
    return { incident, onset: open.onset, ended: open.closed, evidence };
  });
}
