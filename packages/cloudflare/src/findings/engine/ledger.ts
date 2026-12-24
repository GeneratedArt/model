import type { Sha256 } from "@generatedart/contracts";
import { ConnectorError, type Context } from "../../core/contracts/index.ts";
import { saysTheSame } from "./evaluate.ts";
import type { Observed, Report } from "./model.ts";

export type FindingStatus = "open" | "unknown" | "accepted" | "resolved";

/** Why a risk is left as it is. A person decided it, and it ends. */
export interface Disposition {
  readonly decision: "accepted_risk" | "false_positive";
  /** An exception of the profile holds only as long as the profile has it. */
  readonly source: "profile" | "person";
  readonly by: string;
  /** A short code. The full reasons belong in the evidence. */
  readonly reason: string;
  readonly evidenceRef: string;
  readonly decidedAt: string;
  readonly expiresAt: string;
}

export interface FindingEvent {
  readonly at: string;
  readonly kind:
    | "opened"
    | "reopened"
    | "not_seen"
    | "answered"
    | "accepted"
    | "expired"
    | "withdrawn"
    | "changed"
    | "resolved";
  /** Who, for the decisions of people. Null for what an evaluation did. */
  readonly by: string | null;
  /** The report or decision behind it. */
  readonly basis: string;
}

/** A finding over time. Events are only added, so earlier decisions stay visible. */
export interface Finding extends Omit<Observed, "result"> {
  readonly schema: "security-finding/1";
  readonly projectKey: string;
  readonly environment: Context["environment"];
  readonly evidenceClass: "synthetic" | "observed";
  readonly status: FindingStatus;
  readonly disposition: Disposition | null;
  readonly firstSeenAt: string;
  /** When it was last there. */
  readonly lastSeenAt: string;
  readonly reportDigest: Sha256;
  readonly events: readonly FindingEvent[];
}

const VERIFIED = new WeakSet();
/** Says that a finding is gone. Only `issueVerification` makes one that counts. */
export interface Verification {
  readonly findingRef: string;
  readonly projectKey: string;
  readonly verifiedBy: string;
  readonly verifiedAt: string;
  readonly reportDigest: Sha256;
}
export function issueVerification(fields: Verification): Verification {
  const verification = Object.freeze({ ...fields });
  VERIFIED.add(verification);
  return verification;
}

const event = (
  at: string,
  kind: FindingEvent["kind"],
  basis: string,
  by: string | null = null,
): FindingEvent => ({ at, kind, by, basis });

function fromObserved({ result, ...rest }: Observed, report: Report): Finding {
  const { projectKey, environment, evidenceClass, evaluatedAt: at, digest } = report;
  return {
    ...rest,
    ...{ schema: "security-finding/1", projectKey, environment, evidenceClass },
    ...{ status: result === "fail" ? "open" : "unknown", disposition: null },
    ...{ firstSeenAt: at, lastSeenAt: at, reportDigest: digest },
    events: [event(at, result === "fail" ? "opened" : "not_seen", digest)],
  };
}

/** Ends decisions whose time is over. */
export function expire(finding: Finding, now: number, basis: string): Finding {
  const { status, disposition } = finding;
  if (status !== "accepted" || disposition === null) return finding;
  if (now < Date.parse(disposition.expiresAt)) return finding;
  return reopen(finding, now, "expired", basis);
}

/** Ends the decision that a finding is left as it is. */
export function reopen(
  finding: Finding,
  now: number,
  kind: "expired" | "withdrawn",
  basis: string,
): Finding {
  const events = [...finding.events, event(new Date(now).toISOString(), kind, basis)];
  return { ...finding, status: "open", disposition: null, events };
}

/**
 * Carries findings on with a new report. Something that is no longer seen stays open, because
 * only an independent verification resolves it.
 */
export function advance(before: readonly Finding[], report: Report): Finding[] {
  const { evaluatedAt: at, digest, projectKey, environment } = report;
  if (before.some((f) => f.projectKey !== projectKey || f.environment !== environment)) {
    throw new ConnectorError("policy_denied", "a finding belongs elsewhere");
  }
  // Made up evidence says nothing about a real problem, in either direction.
  if (before.some((f) => f.evidenceClass !== report.evidenceClass)) {
    throw new ConnectorError("conflict", "the report has another kind of evidence");
  }
  if (before.some((f) => f.events.some((e) => e.at > at))) {
    throw new ConnectorError("stale_state", "the report is older than what is known");
  }
  const now = new Map(report.findings.map((f) => [f.findingRef, f]));
  const known = new Set(before.map((f) => f.findingRef));
  const complete = new Map(
    report.coverage
      .filter((c) => c.state === "complete")
      .map((c) => [`${c.ruleId} ${c.scopeAlias}`, c.observedFrom ?? ""]),
  );
  const carried = before.map((old): Finding => {
    const finding = expire(old, Date.parse(at), digest);
    const next = now.get(finding.findingRef);
    if (next === undefined) {
      const since = complete.get(`${finding.rule.id} ${finding.scopeAlias}`) ?? "";
      // An older reading cannot answer a newer question.
      const isAnswered = finding.status === "unknown" && since > finding.lastSeenAt;
      if (!isAnswered) return finding;
      // It never was more than a question, and now it has an answer.
      const events = [...finding.events, event(at, "answered", digest)];
      return { ...finding, status: "resolved", reportDigest: digest, events };
    }
    return carry(finding, next, report);
  });
  const added = report.findings
    .filter((f) => !known.has(f.findingRef))
    .map((f) => fromObserved(f, report));
  return [...carried, ...added];
}

function carry(finding: Finding, next: Observed, report: Report): Finding {
  const { evaluatedAt: at, digest } = report;
  const fresh = fromObserved(next, report);
  const updated = {
    ...fresh,
    ...{ firstSeenAt: finding.firstSeenAt, disposition: finding.disposition },
  };
  const add = (kind: FindingEvent["kind"]) => [...finding.events, event(at, kind, digest)];
  if (next.result === "unknown") {
    // Not being able to look does not make a known problem go away.
    if (finding.status === "open" || finding.status === "accepted") {
      return { ...finding, missing: next.missing };
    }
    const events = finding.status === "unknown" ? finding.events : add("not_seen");
    return { ...updated, status: "unknown", events };
  }
  if (finding.status === "accepted") {
    const isSame = saysTheSame({ ...finding, result: "fail" }, next);
    if (isSame) return { ...updated, status: "accepted", events: finding.events };
    // Somebody accepted something else than what is there now.
    return { ...updated, disposition: null, status: "open", events: add("changed") };
  }
  const kind = finding.status === "resolved" ? "reopened" : "opened";
  const events = finding.status === "open" ? finding.events : add(kind);
  return { ...updated, status: "open", events };
}

/** Records a decision. Who may decide is checked in `remediation`. */
export function accept(finding: Finding, disposition: Disposition): Finding {
  if (finding.status !== "open") {
    throw new ConnectorError("conflict", "only an open finding can be accepted");
  }
  const { decidedAt, by, evidenceRef } = disposition;
  const events = [...finding.events, event(decidedAt, "accepted", evidenceRef, by)];
  return { ...finding, status: "accepted", disposition, events };
}

/** The only way for a problem to end. */
export function resolve(finding: Finding, verification: Verification): Finding {
  if (!VERIFIED.has(verification)) {
    throw new ConnectorError("policy_denied", "nobody verified this");
  }
  const { findingRef, projectKey, verifiedAt, verifiedBy, reportDigest } = verification;
  if (findingRef !== finding.findingRef || projectKey !== finding.projectKey) {
    throw new ConnectorError("conflict", "the verification is about another finding");
  }
  if (finding.status === "resolved" || finding.lastSeenAt >= verifiedAt) {
    throw new ConnectorError("stale_state", "the finding was seen after that");
  }
  const events = [...finding.events, event(verifiedAt, "resolved", reportDigest, verifiedBy)];
  return { ...finding, status: "resolved", disposition: null, reportDigest, events };
}
