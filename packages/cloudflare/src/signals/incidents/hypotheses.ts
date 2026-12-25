import {
  toMs,
  type Hypothesis,
  type Incident,
  type MetricKind,
  type RelatedChange,
  type Signal,
} from "../contracts/index.ts";

/** What was measured around one incident. Every answer can be "not measured". */
export class Facts {
  readonly #during: readonly Signal[];
  readonly #before: readonly Signal[];
  readonly related: readonly RelatedChange[];
  readonly gaps: readonly string[];

  constructor(
    incident: Incident,
    signals: readonly Signal[],
    related: readonly RelatedChange[],
    gaps: readonly string[],
  ) {
    const [first, last] = [toMs(incident.firstSeen), toMs(incident.lastSeen)];
    this.#during = signals.filter(
      (s) => toMs(s.windowStart) < last && toMs(s.windowEnd) > first && s.value !== null,
    );
    this.#before = signals.filter((s) => toMs(s.windowEnd) <= first && s.value !== null);
    this.related = related;
    this.gaps = gaps;
  }

  /** Highest value of one window during the incident. */
  peak(kind: MetricKind): number | null {
    const values = this.#during.filter((s) => s.kind === kind).map((s) => s.value ?? 0);
    return values.length === 0 ? null : Math.max(...values);
  }

  /** Median of the windows before it. */
  usual(kind: MetricKind): number | null {
    const values = this.#before
      .filter((s) => s.kind === kind)
      .map((s) => s.value ?? 0)
      .sort((a, b) => a - b);
    return values[Math.floor(values.length / 2)] ?? null;
  }

  /** `null` when the metric was not measured during the incident. */
  occurred(kind: MetricKind): Finding {
    const peak = this.peak(kind);
    if (peak === null) return { holds: null, text: `${kind} was not measured` };
    // A zero from an incomplete reading does not show that nothing happened.
    const partial = this.#during.some((s) => s.kind === kind && s.coverage.state !== "complete");
    if (peak === 0 && partial) return { holds: null, text: `${kind} was only partly measured` };
    return { holds: peak > 0, text: `${kind} peaked at ${format(peak)} in one window` };
  }

  /** At least twice the usual value. Needs a measurement from before the incident. */
  raised(kind: MetricKind): Finding {
    const [peak, usual] = [this.peak(kind), this.usual(kind)];
    if (peak === null || usual === null) {
      return { holds: null, text: `${kind} has no measurement to compare with` };
    }
    return {
      holds: peak > 0 && peak >= usual * 2,
      text: `${kind} peaked at ${format(peak)}, usually ${format(usual)}`,
    };
  }
}

const format = (n: number): string => String(Math.round(n * 100) / 100);

export interface Finding {
  /** True supports, false contradicts, null is missing evidence. */
  readonly holds: boolean | null;
  readonly text: string;
}
const not = ({ holds, text }: Finding): Finding => ({
  holds: holds === null ? null : !holds,
  text,
});

interface Candidate {
  readonly id: string;
  readonly conditions: readonly string[] | "any";
  readonly statement: string;
  /** The most this kind of evidence can ever show. */
  readonly ceiling: Hypothesis["confidence"];
  readonly look: (facts: Facts) => readonly Finding[];
  /** Read-only steps that would confirm or refute it. */
  readonly diagnose: readonly string[];
  readonly fix: string;
  /** How to show that the fix works. */
  readonly verify: string;
}

const PIPELINE = [
  ...(["queue_dead_letters", "queue_delay", "queue_stalled", "queue_growing"] as const),
  "worker_error_rate",
];

function deploymentFindings({ related }: Facts): Finding[] {
  const deployments = related.filter(({ change }) => change.kind === "deployment");
  const [nearest] = deployments.filter(({ relation }) => relation !== "after");
  if (nearest === undefined) return [{ holds: false, text: "no deployment precedes the onset" }];
  const minutes = Math.round(Math.abs(nearest.deltaMs) / 60_000);
  const { alias, revision } = nearest.change;
  const what = `deployment ${alias} at commit ${revision?.slice(0, 12) ?? "unknown"}`;
  return nearest.relation === "before"
    ? [
        { holds: true, text: `${what} was ${minutes} min before the onset` },
        { holds: null, text: "no comparison with the previous version" },
      ]
    : [{ holds: null, text: `${what} is too close to the onset to order them` }];
}

/** The failed build and the last good one before it, if any. */
function buildFindings({ related }: Facts, sameRevision: boolean): Finding[] {
  const builds = related.filter(({ change }) => change.kind === "build");
  const failed = builds.find(({ change }) => change.status === "failed");
  if (failed === undefined) return [{ holds: null, text: "no receipt of the failed build" }];
  const good = builds.find(
    ({ change, deltaMs }) =>
      change.alias === failed.change.alias &&
      change.status === "succeeded" &&
      deltaMs > failed.deltaMs,
  );
  const same = good?.change.revision === failed.change.revision;
  return [
    good === undefined
      ? { holds: null, text: "no earlier successful build to compare with" }
      : {
          holds: same === sameRevision,
          text: same
            ? "the same commit was built successfully before"
            : "the last successful build was of another commit",
        },
    failed.change.log === "available"
      ? { holds: null, text: "the build log was not read" }
      : { holds: null, text: "the build log is not available" },
  ];
}

export const CANDIDATES: readonly Candidate[] = [
  {
    id: "capture_exceeds_time_limit",
    conditions: PIPELINE,
    statement: "Pages need longer to render than the capture step waits.",
    ceiling: "high",
    look: (f) => [f.occurred("log.render_timeout"), f.occurred("queue.delivery_failed")],
    diagnose: [
      "Compare the render time of the failed previews with the configured limit.",
      "Render one failed synthetic preview offline and record the time to the ready signal.",
    ],
    fix: "Wait for an explicit ready signal with a bounded limit, and record a timeout as its own result.",
    verify:
      "Run the capture test with a page that becomes ready just before, just after and never within the limit.",
  },
  {
    id: "consumer_capacity",
    conditions: PIPELINE,
    statement: "Messages arrive faster than the consumers finish them.",
    ceiling: "high",
    look: (f) => [
      f.raised("queue.backlog"),
      f.raised("queue.written"),
      not(f.occurred("log.render_timeout")),
    ],
    diagnose: ["Compare written and consumed messages, and the consumer concurrency, per window."],
    fix: "Adjust batch size or concurrency, or slow down producers when the backlog grows.",
    verify:
      "Replay the arrival pattern against a simulated queue and check that the backlog drains.",
  },
  {
    id: "consumer_stopped",
    conditions: ["queue_stalled"],
    statement: "The consumer does not run, or is not connected to the queue.",
    // The condition itself already says that nothing is finished.
    ceiling: "medium",
    look: (f) => [
      not(f.occurred("queue.consumed")),
      not(f.occurred("queue.delivery_failed")),
      { holds: null, text: "the consumer settings were not read" },
    ],
    diagnose: ["Read the consumers of the queue and whether delivery is paused."],
    fix: "Propose connecting or resuming the consumer after its settings are confirmed.",
    verify: "Check that messages are finished again and that the backlog falls.",
  },
  {
    id: "storage_writes_fail",
    conditions: PIPELINE,
    statement: "Finished captures cannot be stored.",
    ceiling: "high",
    look: (f) => [f.occurred("log.storage_write_failed"), f.occurred("worker.errors")],
    diagnose: ["Read the bucket configuration and list the newest preview objects by alias."],
    fix: "Retry the write with the same key, and do not mark a preview as done before it is stored.",
    verify: "Inject one failed write in a test and check that a retry stores exactly one object.",
  },
  {
    id: "recent_deployment",
    conditions: PIPELINE,
    statement: "A deployment before the onset changed the behaviour.",
    // Order in time alone never shows more than this.
    ceiling: "medium",
    look: deploymentFindings,
    diagnose: ["Compare the commits of the two versions, and the metrics per version."],
    fix: "Propose going back to the previous version while the difference is examined.",
    verify: "Run the regression tests on both commits and keep the one that differs.",
  },
  {
    id: "source_change_broke_build",
    conditions: ["build_failure"],
    statement: "The commit that was built contains the fault.",
    ceiling: "medium",
    look: (f) => buildFindings(f, false),
    diagnose: ["Build the failed and the last good commit offline with the pinned toolchain."],
    fix: "Correct the commit after the offline build shows the failing step.",
    verify: "Add the failing input to the build tests and run them on both commits.",
  },
  {
    id: "build_environment_changed",
    conditions: ["build_failure"],
    statement: "The build environment or a dependency changed while the source did not.",
    ceiling: "medium",
    look: (f) => buildFindings(f, true),
    diagnose: ["Compare the tool versions and the lockfile of the two builds."],
    fix: "Pin the tool version or dependency that differs.",
    verify: "Build the same commit twice from the lockfile and compare the results.",
  },
  {
    id: "measurement_incomplete",
    conditions: "any",
    statement: "Part of the picture is missing, so the extent may be wrong.",
    ceiling: "low",
    look: (f) => [
      f.gaps.length > 0
        ? { holds: true, text: `${f.gaps.length} kinds of evidence are incomplete` }
        : { holds: false, text: "every requested signal was complete" },
    ],
    diagnose: ["Read the missing signals again after they have settled."],
    fix: "None for the service. Close the gap in the monitoring.",
    verify: "Repeat the report and check that the list of missing evidence is empty.",
  },
];

const applies = ({ conditions }: Candidate, condition: string): boolean =>
  conditions === "any" || conditions.includes(condition);

export const candidatesFor = (condition: string): Candidate[] =>
  CANDIDATES.filter((candidate) => applies(candidate, condition));

function confidenceOf(
  { ceiling }: Candidate,
  findings: readonly Finding[],
): Hypothesis["confidence"] {
  const count = (holds: boolean | null) => findings.filter((f) => f.holds === holds).length;
  const [yes, no, open] = [count(true), count(false), count(null)];
  const level = yes >= 2 && no === 0 && open === 0 ? 2 : yes > 0 && no === 0 ? 1 : 0;
  const order = ["low", "medium", "high"] as const;
  return order[Math.min(level, order.indexOf(ceiling))] ?? "low";
}

/** Every candidate for the condition, also the ones that the evidence speaks against. */
export function weigh(condition: string, facts: Facts): Hypothesis[] {
  const order = { high: 0, medium: 1, low: 2 };
  return candidatesFor(condition)
    .map((candidate): Hypothesis => {
      const findings = candidate.look(facts);
      const texts = (holds: boolean | null) =>
        findings.filter((f) => f.holds === holds).map((f) => f.text);
      return {
        id: candidate.id,
        statement: candidate.statement,
        confidence: confidenceOf(candidate, findings),
        causeEstablished: false,
        supporting: texts(true),
        contradicting: texts(false),
        missing: texts(null),
      };
    })
    .sort(
      (a, b) =>
        order[a.confidence] - order[b.confidence] ||
        b.supporting.length -
          b.contradicting.length -
          a.supporting.length +
          a.contradicting.length ||
        (a.id < b.id ? -1 : 1),
    );
}
