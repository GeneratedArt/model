import type { Permission, Route } from "./rights.ts";

/** null always means that nobody has looked. Anything but an explicit `true` is not a yes. */
export interface PilotEvidence {
  route: Route;
  masterDigest: string;
  permission: Permission;
  /** The artist approved this exact master for this exact route. */
  artistApproved: boolean | null;
  /** Commitments from people outside the project. Interest and page views do not count. */
  demand: { commitments: number; needed: number } | null;
  /** Money in the smallest unit of one currency, with returns and replacements included. */
  economics: { incomePerUnit: number; costPerUnit: number } | null;
  /** Judged by a person on a real sample. */
  sampleAccepted: boolean | null;
  privacyReviewed: boolean | null;
}

export interface PilotDecision {
  route: Route;
  recommendation: "go" | "defer" | "reject";
  reasons: string[];
  /** Even `go` only asks the owner. It orders, issues and announces nothing. */
  next: "owner_decision" | "collect_evidence" | "stop";
}

const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

export function decidePilot(e: PilotEvidence): PilotDecision {
  const reject: string[] = [];
  const defer: string[] = [];
  if (e.artistApproved === false) reject.push("artist_declined");
  if (e.permission.reason === "revoked") reject.push("permission_revoked");
  if (e.sampleAccepted === false) reject.push("sample_rejected");
  if (e.privacyReviewed === false) reject.push("privacy_review_failed");
  const amounts = e.economics && [e.economics.incomePerUnit, e.economics.costPerUnit];
  const [income = 0, cost = 0] = amounts?.every(isCount) ? amounts : [];
  const economicsKnown = amounts?.every(isCount) === true;
  if (economicsKnown && income <= cost) {
    reject.push("loses_money_on_each_unit");
  }
  if (e.permission.route !== e.route || e.permission.masterDigest !== e.masterDigest) {
    defer.push("permission_is_for_something_else");
  } else if ((e.permission.allowed as unknown) !== true && e.permission.reason !== "revoked") {
    defer.push("permission_missing");
  }
  if (e.artistApproved !== true && e.artistApproved !== false)
    defer.push("artist_approval_missing");
  if (e.demand === null) defer.push("no_demand_evidence");
  else if (
    !isCount(e.demand.needed) ||
    !isCount(e.demand.commitments) ||
    e.demand.needed < 1 ||
    e.demand.commitments < e.demand.needed
  )
    defer.push("demand_too_low");
  if (!economicsKnown) defer.push("economics_unknown");
  if (e.sampleAccepted !== true && e.sampleAccepted !== false) defer.push("no_physical_sample");
  if (e.privacyReviewed !== true && e.privacyReviewed !== false) defer.push("privacy_not_reviewed");
  const reasons = [...reject, ...defer];
  if (reject.length > 0) {
    return { route: e.route, recommendation: "reject", reasons, next: "stop" };
  }
  if (defer.length > 0) {
    return { route: e.route, recommendation: "defer", reasons, next: "collect_evidence" };
  }
  return { route: e.route, recommendation: "go", reasons, next: "owner_decision" };
}
