import {
  alias,
  count,
  digest,
  instant,
  items,
  list,
  object,
  oneOf,
  optional,
  orNull,
  page,
  plan,
  read,
  ref,
  text,
  window,
} from "./build.ts";

const pages = optional(page);
const names = list(text(60), 20);
const granularity = oneOf("minute", "hour", "day");
const number = { type: "number" };
/** A missing value is `null`. It is not zero. */
const series = object({
  metric: text(60),
  unit: text(30),
  sampling: orNull(number),
  points: list(object({ start: instant, value: orNull(number) }), 1500),
});
const metrics = object({ window, series: list(series, 20) });

/** Metrics, logs and cost. #85, #86 and #87. */
export const telemetry = [
  read("query_worker_analytics", "Read named metrics of one Worker over a time window.", {
    scope: "resource",
    ops: ["graphql.worker_metrics"],
    input: { workerAlias: alias, metricNames: names, window, "granularity?": granularity },
    output: metrics,
  }),
  read("query_queue_metrics", "Read backlog, dead-letter and consumer metrics of one queue.", {
    scope: "resource",
    ops: ["graphql.queue_metrics"],
    input: { queueAlias: alias, metricNames: names, window },
    output: metrics,
  }),
  read("inspect_service_health", "Show the health signals known for one resource.", {
    scope: "resource",
    ops: ["healthchecks.list", "graphql.worker_metrics"],
    input: { resourceAlias: alias, window },
    output: object({
      state: oneOf("healthy", "degraded", "unhealthy", "unknown"),
      signals: list(object({ kind: text(60), state: text(30), observedAt: instant }), 50),
    }),
  }),
  read("get_worker_logs", "Read a Worker's recent log entries with private fields removed.", {
    scope: "resource",
    ops: ["observability.telemetry.query"],
    input: { workerAlias: alias, window, ...pages },
    output: items({ at: instant, level: text(20), event: text(80), summary: text(500) }),
  }),
  read("query_logs", "Search one resource's logs by level and time.", {
    scope: "resource",
    ops: ["observability.telemetry.query"],
    input: {
      resourceAlias: alias,
      window,
      "level?": oneOf("debug", "info", "warn", "error"),
      ...pages,
    },
    output: items({ at: instant, level: text(20), event: text(80), summary: text(500) }),
  }),
  read("inspect_security_events", "Count a zone's security events by kind.", {
    scope: "zone",
    ops: ["graphql.security_events"],
    input: { zoneAlias: alias, window },
    output: object({ window, counts: list(object({ kind: text(60), count }), 50) }),
  }),
  read("query_security_events", "List a zone's security events. Visitor details are removed.", {
    scope: "zone",
    ops: ["graphql.security_events"],
    input: { zoneAlias: alias, window, "eventKinds?": names, ...pages },
    output: items({ at: instant, kind: text(60), action: text(40), ruleAlias: orNull(alias) }),
  }),
  read("inspect_usage", "Read named usage metrics of one scope.", {
    scope: "account",
    ops: ["billing.usage.get"],
    input: { scopeAlias: alias, window, metricKeys: names },
    output: metrics,
  }),
  read("inspect_billing", "Read costs of one scope. Unassigned shares are named as such.", {
    scope: "account",
    ops: ["billing.usage.get"],
    input: { scopeAlias: alias, window },
    output: object({
      window,
      lines: list(
        object({
          category: text(80),
          amount: orNull(text(30)),
          currency: orNull(text(3)),
          basis: oneOf("actual", "estimate", "unknown"),
          assigned: { type: "boolean" },
        }),
      ),
    }),
  }),
];

const severity = oneOf("info", "low", "medium", "high", "critical");
const finding = {
  findingRef: ref,
  rule: text(80),
  resourceAlias: alias,
  severity,
  status: oneOf("open", "unknown", "accepted", "resolved"),
  why: text(500),
  observedAt: instant,
};
const report = object({ findings: list(object(finding)), passed: count, unknown: count });
const planned = object({
  planRef: ref,
  planDigest: digest,
  steps: list(object({ step: text(60), change: text(300), recovery: text(300) }), 50),
  impact: list(alias, 50),
});

/** Findings and incidents. #70, #84, #91, #92 and #93. */
export const diagnosis = [
  read("inspect_security_findings", "List the security findings of one scope.", {
    scope: "project",
    local: "findings.list",
    input: { scopeAlias: alias, "severity?": severity, ...pages },
    output: items(finding),
  }),
  read("evaluate_security_snapshot", "Run a versioned rule set over a stored snapshot.", {
    scope: "project",
    local: "findings.evaluate",
    input: { snapshotRef: ref, ruleSetVersion: text(20) },
    output: report,
  }),
  read("audit_security_configuration", "Compare a stored snapshot with the required profile.", {
    scope: "project",
    local: "findings.audit",
    input: { snapshotRef: ref, profileRef: ref },
    output: report,
  }),
  read("inspect_incident", "Show one incident with its evidence and competing explanations.", {
    scope: "project",
    local: "incidents.inspect",
    input: { incidentRef: ref },
    output: object({
      incidentRef: ref,
      fingerprint: digest,
      status: oneOf("open", "recovered", "unknown"),
      affected: list(alias, 50),
      firstSeen: instant,
      lastSeen: instant,
      hypotheses: list(
        object({ statement: text(500), confidence: number, evidenceRefs: list(ref, 20) }),
        10,
      ),
      missingEvidence: list(text(200), 20),
    }),
  }),
  read(
    "create_incident_report",
    "Detect incidents in a window and draft an issue. Posts nothing.",
    {
      scope: "project",
      local: "incidents.report",
      input: { scopeAlias: alias, window },
      output: object({
        incidentRefs: list(ref, 50),
        draftTitle: text(200),
        draftBody: text(20000),
      }),
    },
  ),
  plan("create_remediation_plan", "Turn a finding into a reviewable plan. Changes nothing.", {
    scope: "project",
    local: "remediation.plan",
    input: { findingRef: ref, baselineRef: ref },
    output: planned,
  }),
  read("verify_remediation", "Check fresh evidence against a plan's expected result.", {
    scope: "project",
    local: "remediation.verify",
    input: { planRef: ref, postEvidenceRef: ref },
    output: object({ disposition: oneOf("corrected", "not_corrected", "regressed", "unknown") }),
  }),
];
export { planned };
