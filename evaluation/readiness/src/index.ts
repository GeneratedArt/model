import {
  evidenceDigest,
  exactRevision,
  readExact,
  SHA,
  REV,
  LABEL,
  type RecordStore,
  type Revision,
  type EvidenceClass,
  type State,
} from "../../protocol/src/evidence.ts";

export interface PullRecord extends Revision {
  number: number;
  phase: "draft" | "open" | "merged" | "closed";
  /** The source revision required by a stacked change, when applicable. */
  prerequisite: string | null;
  toolchain: string;
  permission: "offline" | "authorized-readonly" | "unauthorized";
  author: string;
}
export interface Criterion {
  id: string;
  receipt: string | null;
}
export interface ReadinessInput {
  issue: number;
  session: string;
  target: Revision;
  pull: PullRecord | null;
  criteria: readonly Criterion[];
  review: string | null;
  revisionObservedAt: number;
  deprecated: boolean;
}
interface CheckEvidence {
  schema: "generatedart.readiness-check/v1";
  issue: number;
  session: string;
  revision: Revision;
  criteria: string;
  toolchain: string;
  state: State;
  evidenceClass: EvidenceClass;
  artifact: string | null;
}
interface IndependentReview {
  schema: "generatedart.readiness-review/v1";
  issue: number;
  session: string;
  revision: Revision;
  reviewer: string;
  author: string;
  criteriaDigest: string;
  disposition: "accepted" | "changes-requested";
  reviewedAt: number;
}
export interface ReadinessContext {
  store: RecordStore;
  now: number;
  independentReviewers: ReadonlySet<string>;
  mergedPrerequisites: ReadonlySet<string>;
}
const allowedStates: readonly State[] = ["pass", "fail", "skipped", "missing", "unsupported"];

export function reconcile(input: ReadinessInput, host: ReadinessContext) {
  const { pull, target, issue, session, criteria, revisionObservedAt } = input;
  if (
    !Number.isSafeInteger(issue) ||
    issue < 1 ||
    !LABEL.test(session) ||
    !exactRevision(target, target) ||
    !Number.isSafeInteger(revisionObservedAt) ||
    !Number.isSafeInteger(host.now) ||
    revisionObservedAt > host.now ||
    criteria.length === 0 ||
    criteria.length > 200 ||
    !criteria.every(({ id }) => LABEL.test(id)) ||
    new Set(criteria.map(({ id }) => id)).size !== criteria.length
  )
    throw new Error("invalid-readiness-input");

  const blockers: string[] = [];
  if (!pull) blockers.push("implementation-not-recorded");
  if (
    pull &&
    (!exactRevision(pull, target) ||
      !SHA.test(pull.toolchain) ||
      !SHA.test(pull.author) ||
      !Number.isSafeInteger(pull.number) ||
      pull.number < 1 ||
      !["draft", "open", "merged", "closed"].includes(pull.phase))
  )
    blockers.push("head-mismatch");
  if (pull && !["offline", "authorized-readonly"].includes(pull.permission))
    blockers.push("permission");
  if (pull?.phase === "closed") blockers.push("closed-without-merge");
  if (
    pull?.prerequisite &&
    (!REV.test(pull.prerequisite) || !host.mergedPrerequisites.has(pull.prerequisite))
  )
    blockers.push("unmerged-prerequisite");

  const ordered = [...criteria].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const results = ordered.map(({ id, receipt }) => {
    const row = receipt === null ? null : (readExact(host.store, receipt) as CheckEvidence | null);
    const valid =
      row?.schema === "generatedart.readiness-check/v1" &&
      row.issue === issue &&
      row.session === session &&
      exactRevision(row.revision, target) &&
      row.criteria === id &&
      row.toolchain === pull?.toolchain &&
      allowedStates.includes(row.state) &&
      ["observed", "synthetic"].includes(row.evidenceClass) &&
      (row.state === "pass" || row.state === "fail"
        ? row.artifact !== null && readExact(host.store, row.artifact) !== null
        : row.artifact === null);
    return {
      id,
      receipt: valid ? receipt : null,
      evidenceClass: valid ? row.evidenceClass : null,
      state: valid ? row.state : ("missing" as const),
    };
  });
  const criteriaDigest = evidenceDigest({ issue, session, results });
  const review =
    input.review === null
      ? null
      : (readExact(host.store, input.review) as IndependentReview | null);
  const reviewed =
    review?.schema === "generatedart.readiness-review/v1" &&
    review.issue === issue &&
    review.session === session &&
    exactRevision(review.revision, target) &&
    review.disposition === "accepted" &&
    review.author === pull?.author &&
    review.reviewer !== review.author &&
    host.independentReviewers.has(review.reviewer) &&
    review.criteriaDigest === criteriaDigest &&
    Number.isSafeInteger(review.reviewedAt) &&
    review.reviewedAt >= revisionObservedAt &&
    review.reviewedAt <= host.now;

  if (!reviewed) blockers.push("independent-exact-head-review");
  if (results.some(({ state }) => state === "fail")) blockers.push("criterion-failed");
  if (results.some(({ state, evidenceClass }) => state !== "pass" || evidenceClass !== "observed"))
    blockers.push("mandatory-evidence-incomplete");

  const status = input.deprecated
    ? "deprecated"
    : blockers.some((reason) =>
          [
            "head-mismatch",
            "permission",
            "criterion-failed",
            "closed-without-merge",
            "unmerged-prerequisite",
          ].includes(reason),
        )
      ? "blocked"
      : !pull
        ? "proposed"
        : results.every(
              ({ state, evidenceClass }) => state === "pass" && evidenceClass === "observed",
            ) && reviewed
          ? "qualified"
          : pull.phase === "merged"
            ? "implemented"
            : "partially-implemented";
  const record = {
    schema: "generatedart.readiness-record/v1",
    issue,
    session,
    target,
    pull,
    revisionObservedAt,
    review: reviewed ? input.review : null,
    results,
    criteriaDigest,
    blockers,
    status,
    updateSuggested: status === "qualified" ? "review-acceptance" : "record-open-evidence",
    promotionAuthorized: false,
  } as const;
  return { ...record, digest: evidenceDigest(record) };
}

export interface LedgerEntry {
  schema: "generatedart.readiness-ledger/v1";
  ordinal: number;
  previous: string | null;
  record: string;
  digest: string;
}
export function appendEntry(head: LedgerEntry | null, record: string): LedgerEntry {
  if (!SHA.test(record)) throw new Error("invalid-record-digest");
  const entry = {
    schema: "generatedart.readiness-ledger/v1" as const,
    ordinal: head === null ? 0 : head.ordinal + 1,
    previous: head?.digest ?? null,
    record,
  };
  return { ...entry, digest: evidenceDigest(entry) };
}

/** A trusted external head prevents a rewritten or shortened chain from appearing current. */
export function verifyLedger(entries: readonly LedgerEntry[], anchoredHead: string): boolean {
  if (!SHA.test(anchoredHead) || entries.length === 0 || entries.length > 20000) return false;
  let previous: LedgerEntry | null = null;
  const seen = new Set<string>();
  for (const entry of entries) {
    if (!SHA.test(entry.record) || seen.has(entry.record)) return false;
    const { digest, ...body } = entry;
    const expected = appendEntry(previous, entry.record);
    if (digest !== expected.digest || digest !== evidenceDigest(body)) return false;
    previous = entry;
    seen.add(entry.record);
  }
  return previous?.digest === anchoredHead;
}
