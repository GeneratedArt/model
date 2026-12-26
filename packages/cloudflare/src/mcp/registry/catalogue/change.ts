import {
  alias,
  count,
  flag,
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
  write,
} from "./build.ts";
import { planned } from "./signals.ts";

const intent = (kind: string, fields: Parameters<typeof object>[0]) =>
  object({ kind: { const: kind }, ...fields });

/** Plans, reviews and the simulated executor. #83, #88, #89, #90, #94 and #103. */
export const change = [
  read(
    "validate_configuration",
    "Check a stored configuration against a target. Changes nothing.",
    {
      scope: "resource",
      local: "change.validate",
      input: { configRef: ref, targetAlias: alias },
      output: object({
        valid: flag,
        diagnostics: list(
          object({ level: oneOf("error", "warning"), at: text(200), what: text(300) }),
        ),
      }),
    },
  ),
  read(
    "get_change_baseline",
    "Read what a change would start from. A plan needs the reference and fails if it is outdated.",
    {
      scope: "resource",
      local: "change.baseline",
      input: { resourceAlias: alias, scopeAlias: alias, changeKind: text(40) },
      output: object({ baselineRef: ref }),
    },
  ),
  read("get_change_plan", "Read a stored plan and how far it is.", {
    scope: "project",
    local: "change.read",
    input: { planRef: ref },
    output: planned,
  }),
  plan("plan_recovery", "Plan how to undo what another plan left behind. Changes nothing.", {
    scope: "project",
    local: "change.plan.recovery",
    input: { planRef: ref },
    output: planned,
  }),
  plan("deploy_worker", "Plan a Worker upload and rollout. Changes nothing.", {
    scope: "resource",
    local: "change.plan.worker_deploy",
    input: {
      workerAlias: alias,
      artifactRef: ref,
      baselineRef: ref,
      trafficPercent: { type: "integer", enum: [0, 1, 5, 10, 25, 50, 100] },
    },
    output: planned,
  }),
  plan(
    "rollback_worker",
    "Plan a return to an earlier Worker version. Stored data is not rolled back.",
    {
      scope: "resource",
      local: "change.plan.worker_rollback",
      input: { workerAlias: alias, knownVersionAlias: alias, baselineRef: ref },
      output: planned,
    },
  ),
  plan("deploy_configuration", "Plan the difference between a stored configuration and a target.", {
    scope: "resource",
    local: "change.plan.configuration",
    input: { configRef: ref, targetAlias: alias },
    output: planned,
  }),
  plan("configure_resource", "Plan one typed change to a resource. Changes nothing.", {
    scope: "resource",
    local: "change.plan.resource",
    input: {
      resourceAlias: alias,
      baselineRef: ref,
      intent: {
        oneOf: [
          intent("dns_record", {
            recordType: oneOf("A", "AAAA", "CNAME", "TXT", "CAA"),
            targetAlias: alias,
            ttl: { type: "integer", enum: [1, 60, 300, 3600, 86400] },
            proxied: flag,
          }),
          intent("worker_route", { workerAlias: alias, zoneAlias: alias }),
          intent("queue_consumer", {
            workerAlias: alias,
            batchSize: { type: "integer", minimum: 1, maximum: 100 },
            maxRetries: { type: "integer", minimum: 0, maximum: 100 },
            maxConcurrency: { type: "integer", minimum: 1, maximum: 250 },
            deadLetterAlias: alias,
          }),
        ],
      },
    },
    output: planned,
  }),
  plan("submit_change_for_review", "Hand a plan and its evidence to an independent reviewer.", {
    scope: "project",
    local: "workflow.submit",
    input: { planRef: ref, evidenceRefs: list(ref, 20) },
    output: object({ proposalRef: ref, state: text(40) }),
  }),
  write("execute_remediation", "Carry out one approved plan in simulation.", {
    scope: "resource",
    local: "change.execute.simulated",
    input: {},
    output: object({ attemptRef: ref, state: oneOf("succeeded", "failed", "recovered") }),
  }),
];

/** The connector itself. #69, #72 and #75. */
export const connector = [
  read("list_capabilities", "List the tools granted to this project and why any cannot be used.", {
    scope: "project",
    local: "registry.capabilities",
    input: {},
    output: object({
      registryRevision: text(71),
      tools: list(
        object({
          tool: text(48),
          version: count,
          risk: oneOf("READ", "PLAN", "DEV_WRITE", "HIGH", "DESTRUCTIVE"),
          approval: oneOf("none", "operator", "owner"),
          state: oneOf("available", "unavailable"),
          reason: orNull(text(40)),
        }),
        200,
      ),
    }),
  }),
  read("list_audit_receipts", "List this project's redacted activity receipts.", {
    scope: "project",
    local: "audit.list",
    input: { "tool?": text(48), ...optional(page) },
    output: items({
      at: instant,
      tool: text(48),
      status: text(20),
      code: orNull(text(64)),
      attempt: count,
    }),
  }),
];
