import type { OperationCall } from "@generatedart/cloudflare";
import type { Receipt } from "@generatedart/contracts";
import { toIso, toMs, windowOf } from "@generatedart/cloudflare/signals/contracts";
import {
  accountData,
  bucketsOf,
  IDS,
  MIN,
  NOW,
  ports,
  queueRow,
  raise,
  receipt,
  settingsData,
  workerRow,
} from "../contracts/provider.ts";
import { IncidentStore, type SystemMap } from "@generatedart/cloudflare/signals/incidents";

// A made-up preview pipeline: a queue of render jobs, a Worker that opens each page in a
// browser and stores the picture, and a separate static site build in CI. The faults are
// invented. None of this describes the state of a real service.

/** Two hours that ended ten minutes ago. */
export const WINDOW = windowOf(NOW - 130 * MIN, NOW - 10 * MIN);
const START = toMs(WINDOW.start);

/** One minute of the pipeline. `minute` counts from the start of the window. */
export interface Minute {
  written?: number;
  consumed?: number;
  deadLettered?: number;
  failed?: number;
  lagMs?: number;
  backlog?: number;
  requests?: number;
  errors?: number;
  /** Text of the log lines of this minute. */
  logs?: string[];
  /** The provider sends no row for this minute. */
  silent?: boolean;
}

export interface Scenario {
  readonly name: string;
  readonly minute: (minute: number) => Minute;
  readonly receipts?: SystemMap["receipts"];
  readonly override?: Record<string, (call: OperationCall) => unknown>;
  /** What a careful reader should conclude, written before the code ran. */
  readonly expected: {
    readonly incidents: readonly (readonly [condition: string, status: string])[];
    /** Best supported explanation of the first incident, and its confidence. */
    readonly leading?: readonly [id: string, confidence: string];
  };
}

const usual: Required<Omit<Minute, "silent" | "logs">> = {
  ...{ written: 6, consumed: 6, deadLettered: 0, failed: 0, lagMs: 2000, backlog: 3 },
  ...{ requests: 30, errors: 0 },
};
const between = (minute: number, from: number, to: number) => minute >= from && minute < to;

export const TIMEOUT = "Page navigation timed out after 25000 ms";
const deploy = (minute: number, revision = "4".repeat(40)): Receipt =>
  receipt({
    ...{ id: `rcp_deploy-${minute}`, action: "deploy" },
    subject: { repositoryId: 1, repository: "example/fixture", revision },
    startedAt: toIso(START + (minute - 1) * MIN),
    finishedAt: toIso(START + minute * MIN),
    createdAt: toIso(START + minute * MIN),
  });
const build = (minute: number, outcome: "pass" | "fail" | "incomplete", revision: string) =>
  receipt({
    ...{ id: `rcp_build-${minute}`, outcome },
    reasonCode: outcome === "pass" ? null : "check_failed",
    subject: { repositoryId: 1, repository: "example/fixture", revision },
    startedAt: toIso(START + (minute - 3) * MIN),
    finishedAt: toIso(START + minute * MIN),
    createdAt: toIso(START + minute * MIN),
  });
const pages = (...list: Receipt[]) =>
  list.map((one) => ({ receipt: one, alias: "pages", kind: "build" as const }));
const deployment = (one: Receipt) => ({
  receipt: one,
  alias: "render",
  kind: "deployment" as const,
});

/** Slow pages from minute 60 to 80: captures time out, retries run out, messages are given up. */
const slowPages = (minute: number): Minute =>
  between(minute, 60, 80)
    ? {
        ...{ consumed: 2, deadLettered: 1, failed: 3, lagMs: 90_000, backlog: 25, errors: 4 },
        logs: [TIMEOUT],
      }
    : {};

export const SCENARIOS = {
  healthy: { name: "an ordinary day", minute: () => ({}), expected: { incidents: [] } },
  previewTimeout: {
    name: "previews time out",
    minute: slowPages,
    expected: {
      incidents: [
        ["queue_dead_letters", "recovered"],
        ["queue_delay", "recovered"],
        ["worker_error_rate", "recovered"],
      ],
      leading: ["capture_exceeds_time_limit", "high"],
    },
  },
  afterDeployment: {
    name: "previews time out half an hour after a deployment",
    minute: slowPages,
    receipts: [deployment(deploy(30))],
    expected: {
      incidents: [
        ["queue_dead_letters", "recovered"],
        ["queue_delay", "recovered"],
        ["worker_error_rate", "recovered"],
      ],
      leading: ["capture_exceeds_time_limit", "high"],
    },
  },
  pagesBuild: {
    name: "a static site build fails and its log is gone",
    minute: () => ({}),
    receipts: pages(build(20, "pass", "5".repeat(40)), build(70, "fail", "6".repeat(40))),
    expected: {
      incidents: [["build_failure", "open"]],
      leading: ["source_change_broke_build", "medium"],
    },
  },
  sameCommitFails: {
    name: "the same commit builds once and then no longer",
    minute: () => ({}),
    receipts: pages(build(20, "pass", "5".repeat(40)), build(70, "fail", "5".repeat(40))),
    expected: {
      incidents: [["build_failure", "open"]],
      leading: ["build_environment_changed", "medium"],
    },
  },
  buildRepaired: {
    name: "a failed build is followed by a good one",
    minute: () => ({}),
    receipts: pages(
      build(20, "fail", "5".repeat(40)),
      build(40, "incomplete", "6".repeat(40)),
      build(70, "pass", "7".repeat(40)),
    ),
    expected: { incidents: [["build_failure", "recovered"]] },
  },
  both: {
    name: "previews time out while an unrelated build fails",
    minute: slowPages,
    receipts: pages(build(20, "pass", "5".repeat(40)), build(70, "fail", "6".repeat(40))),
    expected: {
      incidents: [
        ["queue_dead_letters", "recovered"],
        ["queue_delay", "recovered"],
        ["worker_error_rate", "recovered"],
        ["build_failure", "open"],
      ],
      leading: ["capture_exceeds_time_limit", "high"],
    },
  },
  storage: {
    name: "captures cannot be stored",
    minute: (minute) =>
      between(minute, 60, 80)
        ? { errors: 5, failed: 5, deadLettered: 2, logs: ["R2 put of the preview failed"] }
        : { logs: ["stored"] },
    expected: {
      incidents: [
        ["queue_dead_letters", "recovered"],
        ["worker_error_rate", "recovered"],
      ],
      leading: ["storage_writes_fail", "high"],
    },
  },
  burst: {
    name: "a burst of jobs is more than the consumers can do",
    minute: (minute) =>
      between(minute, 60, 85)
        ? { written: 60, consumed: 8, lagMs: 120_000, backlog: 400, logs: ["stored"] }
        : { logs: ["stored"] },
    expected: {
      incidents: [["queue_delay", "recovered"]],
      leading: ["consumer_capacity", "high"],
    },
  },
  flapping: {
    name: "a delay that swings between the two levels",
    // Never below the lower level between the peaks, so it is one incident.
    minute: (minute) =>
      between(minute, 40, 90) ? { lagMs: minute % 4 < 2 ? 70_000 : 30_000 } : {},
    expected: { incidents: [["queue_delay", "recovered"]] },
  },
  blip: {
    name: "one slow minute",
    minute: (minute) => (minute === 50 ? { lagMs: 90_000, errors: 3 } : {}),
    expected: { incidents: [] },
  },
  revived: {
    name: "a condition that ends and comes back",
    minute: (minute) =>
      between(minute, 30, 35) || between(minute, 90, 95) ? { deadLettered: 1 } : {},
    expected: {
      incidents: [
        ["queue_dead_letters", "recovered"],
        ["queue_dead_letters", "recovered"],
      ],
    },
  },
  consumerStopped: {
    name: "messages arrive and nobody takes them",
    minute: (minute) =>
      between(minute, 60, 90)
        ? { consumed: 0, lagMs: 0, backlog: 6 * (minute - 59), requests: 0, logs: [] }
        : { logs: ["stored"] },
    expected: {
      incidents: [
        ["queue_stalled", "recovered"],
        ["queue_growing", "recovered"],
      ],
      leading: ["consumer_stopped", "medium"],
    },
  },
  goesDark: {
    name: "the metrics stop in the middle of an incident",
    minute: (minute) => (minute >= 65 ? { silent: true } : minute >= 60 ? { deadLettered: 1 } : {}),
    expected: { incidents: [["queue_dead_letters", "unverified"]] },
  },
  ongoing: {
    name: "an incident that is not over",
    minute: (minute) => (minute >= 100 ? { deadLettered: 2 } : {}),
    expected: { incidents: [["queue_dead_letters", "open"]] },
  },
  logsDenied: {
    name: "previews time out and nobody may read the logs",
    minute: slowPages,
    override: { "telemetry.events.query": raise("forbidden") },
    expected: {
      incidents: [
        ["queue_dead_letters", "recovered"],
        ["queue_delay", "recovered"],
        ["worker_error_rate", "recovered"],
      ],
      leading: ["capture_exceeds_time_limit", "medium"],
    },
  },
  queueDenied: {
    name: "the queue cannot be read and the Worker fails",
    minute: slowPages,
    override: { "signals.queue_operations.settings": raise("not_entitled") },
    expected: { incidents: [["worker_error_rate", "recovered"]] },
  },
} as const satisfies Record<string, Scenario>;

/** The scripted provider of one scenario, with everything that the incident tools need. */
export function stage(scenario: Scenario) {
  const at = (ms: number): Minute => scenario.minute(Math.round((ms - START) / MIN));
  const rows = (
    call: OperationCall,
    make: (ms: number, now: Required<Omit<Minute, "silent" | "logs">>) => object[],
  ) =>
    accountData({
      rows: bucketsOf(call, MIN).flatMap((ms) => {
        const now = at(ms);
        return now.silent === true ? [] : make(ms, { ...usual, ...now });
      }),
    });
  const settings = () => settingsData(accountData);
  const base = ports({
    "signals.queue_operations.settings": settings,
    "signals.queue_backlog.settings": settings,
    "signals.worker_invocations.settings": settings,
    "signals.queue_operations.by_minute": (call) =>
      // The provider has no row for a kind of operation that did not happen.
      rows(call, (ms, now) =>
        [
          queueRow(ms, "WriteMessage", "", now.written),
          queueRow(ms, "ReadMessage", "", now.consumed + now.failed, now.lagMs),
          queueRow(ms, "DeleteMessage", "success", now.consumed),
          queueRow(ms, "DeleteMessage", "dlq", now.deadLettered),
          queueRow(ms, "DeleteMessage", "fail", now.failed),
        ].filter(({ count }) => count > 0),
      ),
    "signals.queue_backlog.by_minute": (call) =>
      // A backlog below zero stands for a minute without a row.
      rows(call, (ms, now) =>
        now.backlog < 0
          ? []
          : [
              {
                avg: { messages: now.backlog },
                dimensions: { bucket: toIso(ms).replace(".000Z", "Z"), queueId: IDS.queue },
              },
            ],
      ),
    "signals.worker_invocations.by_minute": (call) =>
      rows(call, (ms, now) => [workerRow(ms, now.requests, now.errors)]),
    "telemetry.events.query": (call) => {
      const { from, to } = call.params?.["timeframe"] as { from: number; to: number };
      const list: object[] = [];
      for (let ms = from; ms < to; ms += MIN) {
        for (const message of at(ms).logs ?? []) {
          list.push({
            timestamp: ms,
            $metadata: { id: `event-${ms}`, level: "error", message, service: IDS.script },
            $workers: { scriptName: IDS.script, outcome: "ok" },
          });
        }
      }
      return { events: { events: list } };
    },
    ...scenario.override,
  });
  const system: SystemMap = {
    ...{ workers: ["render"], queues: ["previews"], receipts: scenario.receipts ?? [] },
  };
  return {
    ...base,
    incidents: new IncidentStore(),
    system: ({ projectKey }: { projectKey: string }, scopeAlias: string) =>
      projectKey === "atlas" && scopeAlias === "main" ? system : null,
  };
}
