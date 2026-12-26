import { isTimestamp, validateRecord, type Receipt } from "@generatedart/contracts";
import {
  ALIAS_SCHEMA,
  compileSchema,
  ConnectorError,
  ENVIRONMENTS,
  type Environment,
  type Schema,
} from "../../core/contracts/index.ts";
import {
  compareText,
  EVIDENCE_CLASS_SCHEMA,
  parseSignal,
  PROJECT_SCHEMA,
  RECEIPT_REF_SCHEMA,
  type Signal,
} from "./signal.ts";
import { toIso, toMs, type Window } from "./time.ts";

/** A deployment or a build, as a receipt or a provider record described it. */
export interface Change {
  readonly version: 1;
  readonly project: string;
  readonly environment: Environment;
  readonly kind: "deployment" | "build";
  readonly alias: string;
  /** Commit it was made from. Null when the evidence does not say. */
  readonly revision: string | null;
  readonly at: string;
  readonly status: "succeeded" | "failed" | "unknown";
  /** Whether its log can be read. `unknown` until somebody looked. */
  readonly log: "available" | "unavailable" | "unknown";
  readonly receiptRef: string;
  readonly evidenceClass: "synthetic" | "observed";
}

export const CHANGE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    ...["version", "project", "environment", "kind", "alias", "revision", "at", "status", "log"],
    ...["receiptRef", "evidenceClass"],
  ],
  properties: {
    version: { const: 1 },
    project: PROJECT_SCHEMA,
    environment: { enum: [...ENVIRONMENTS] },
    kind: { enum: ["deployment", "build"] },
    alias: ALIAS_SCHEMA,
    revision: { type: ["string", "null"], pattern: "^([0-9a-f]{40}|[0-9a-f]{64})$" },
    at: { type: "string" },
    status: { enum: ["succeeded", "failed", "unknown"] },
    log: { enum: ["available", "unavailable", "unknown"] },
    receiptRef: RECEIPT_REF_SCHEMA,
    evidenceClass: EVIDENCE_CLASS_SCHEMA,
  },
} satisfies Schema;
const check = compileSchema<Change>(CHANGE_SCHEMA);

export function parseChange(value: unknown): Change {
  const change = check(value);
  if (!isTimestamp(change.at)) throw new ConnectorError("invalid_request", "/at: not an instant");
  return change;
}

export interface ReceiptScope {
  readonly project: string;
  readonly environment: Environment;
  /** The host's name for the job or deployment target. */
  readonly alias: string;
  readonly kind: Change["kind"];
}

/**
 * Reads the shared CI receipt (#10, #11). Only `pass` and `fail` say anything about the job.
 * Every other outcome leaves the count unmeasured.
 */
export function fromReceipt(
  value: unknown,
  { project, environment, alias, kind }: ReceiptScope,
): { signal: Signal; change: Change } {
  let receipt: Receipt;
  try {
    const record = validateRecord(value);
    if (record.schema !== "Receipt") throw new Error();
    receipt = record;
  } catch {
    throw new ConnectorError("invalid_request", "/receipt: not a valid receipt");
  }
  if (receipt.project !== project) {
    throw new ConnectorError("policy_denied", "/receipt: belongs to another project");
  }
  const known = receipt.outcome === "pass" || receipt.outcome === "fail";
  const { evidenceClass } = receipt.provenance;
  const common = { version: 1, project, environment, receiptRef: receipt.id } as const;
  // A window is never empty, also for a job that took no measurable time.
  const end = Math.max(toMs(receipt.finishedAt), toMs(receipt.startedAt) + 1);
  const signal = parseSignal({
    ...common,
    kind: "ci.job_failed",
    scopeAlias: alias,
    windowStart: receipt.startedAt,
    windowEnd: toIso(end),
    unit: "count",
    value: known ? Number(receipt.outcome === "fail") : null,
    sampling: { method: "none", interval: 1 },
    coverage: known
      ? { state: "complete", reason: null }
      : { state: "none", reason: "inconclusive" },
    observedAt: toIso(Math.max(end, toMs(receipt.createdAt))),
    origin: "ci_receipt",
    evidenceClass,
  });
  const change = parseChange({
    ...common,
    kind,
    alias,
    revision: receipt.subject.revision,
    at: receipt.finishedAt,
    status: receipt.outcome === "pass" ? "succeeded" : known ? "failed" : "unknown",
    log: receipt.artifacts.some(({ name }) => /(^|[-_./])logs?($|[-_./])/.test(name))
      ? "available"
      : "unavailable",
    evidenceClass,
  });
  return { signal, change };
}

export interface RelatedChange {
  readonly change: Change;
  /** Order in time. It does not say that the change had an effect. */
  readonly relation: "before" | "order_unknown" | "after";
  /** Start of the onset minus change. */
  readonly deltaMs: number;
}

export interface CorrelationRules {
  readonly lookbackMs: number;
  /** Clocks may differ by this much. */
  readonly skewMs: number;
}

/**
 * Changes near an onset, nearest first. The onset is the first bad window, because nobody knows
 * when inside it the trouble began. A change inside it, or within the clock skew, has no order.
 */
export function relateChanges(
  onset: Window,
  changes: readonly Change[],
  { lookbackMs, skewMs }: CorrelationRules,
): RelatedChange[] {
  const [start, end] = [toMs(onset.start), toMs(onset.end)];
  return changes
    .map((change): RelatedChange => {
      const at = toMs(change.at);
      const relation =
        at < start - skewMs ? "before" : at > end + skewMs ? "after" : "order_unknown";
      return { change, relation, deltaMs: start - at };
    })
    .filter(({ deltaMs }) => Math.abs(deltaMs) <= lookbackMs)
    .sort(
      (a, b) =>
        Math.abs(a.deltaMs) - Math.abs(b.deltaMs) ||
        compareText(a.change.receiptRef, b.change.receiptRef) ||
        compareText(a.change.alias, b.change.alias),
    );
}
