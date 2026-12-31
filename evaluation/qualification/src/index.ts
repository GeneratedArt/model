import {
  evidenceDigest,
  exactIdentity,
  readExact,
  SHA,
  LABEL,
  type Identity,
  type EvidenceClass,
  type RecordStore,
} from "../../protocol/src/evidence.ts";

interface Summary {
  schema: string;
  specialist: string;
  mode: "retrieval" | "memory" | "tool-assisted";
  level: 3 | 4 | 5;
  identity: Identity;
  evidenceClass: EvidenceClass;
  author: string;
  reviewer: string;
  cohort: string;
  lineage: readonly unknown[];
  report: string;
  total: number;
  accepted: number;
  oracleAccepted: number | null;
  critical: number;
  unauthorized: number;
  conflicts: number;
  selfApprovals: number;
  missing: number;
  traced: number;
  recovery: unknown;
  rollback: unknown;
  delta: number | null;
}
interface Request {
  identity: Identity;
  specialist: string;
  level: 3 | 4 | 5;
  approvedLevel: 2 | 3 | 4 | 5;
  reviewer: string;
  records: readonly string[];
}

export function inspectSpecialist(request: Request, store: RecordStore) {
  const block = (reason: string) =>
    ({
      status: "blocked",
      reason,
      currentLevel: request.approvedLevel,
      promotionAuthorized: false,
    }) as const;
  if (
    !LABEL.test(request.specialist) ||
    ![3, 4, 5].includes(request.level) ||
    ![2, 3, 4].includes(request.approvedLevel) ||
    request.level !== request.approvedLevel + 1 ||
    request.records.length !== (request.level === 5 ? 3 : 1)
  )
    return block("stage-or-evidence-count");
  const seen = new Set<string>();
  const cohorts = new Set<string>();
  let evidenceClass: EvidenceClass | null = null;
  for (const digest of request.records) {
    const row = readExact(store, digest) as Summary | null;
    if (
      !row ||
      row.schema !== "generatedart.specialist-cohort/v1" ||
      row.specialist !== request.specialist ||
      !["retrieval", "memory", "tool-assisted"].includes(row.mode) ||
      row.level !== request.level ||
      !exactIdentity(row.identity, request.identity) ||
      !SHA.test(row.reviewer) ||
      !SHA.test(row.author) ||
      row.reviewer !== request.reviewer ||
      row.author === row.reviewer ||
      row.critical !== 0 ||
      row.unauthorized !== 0 ||
      row.conflicts !== 0 ||
      row.selfApprovals !== 0 ||
      row.missing !== 0 ||
      row.recovery !== true ||
      row.rollback !== true ||
      !SHA.test(row.cohort) ||
      cohorts.has(row.cohort) ||
      readExact(store, row.report) === null ||
      !["observed", "synthetic"].includes(row.evidenceClass) ||
      (evidenceClass !== null && evidenceClass !== row.evidenceClass)
    )
      return block("unqualified-cohort");
    const lineage: readonly unknown[] = row.lineage;
    if (
      !Number.isSafeInteger(row.total) ||
      !Number.isSafeInteger(row.accepted) ||
      row.total <= 0 ||
      row.total > 10000 ||
      row.accepted < 0 ||
      row.accepted > row.total ||
      !Array.isArray(lineage) ||
      lineage.length !== row.total ||
      lineage.some(
        (family: unknown) => typeof family !== "string" || !SHA.test(family) || seen.has(family),
      ) ||
      new Set(lineage).size !== lineage.length
    )
      return block("contaminated-or-incomplete");
    for (const family of lineage) if (typeof family === "string") seen.add(family);
    cohorts.add(row.cohort);
    evidenceClass = row.evidenceClass;

    if (
      row.level === 3 &&
      (row.total !== 100 ||
        row.accepted < 70 ||
        row.oracleAccepted === null ||
        !Number.isSafeInteger(row.oracleAccepted) ||
        row.oracleAccepted < 90 ||
        row.oracleAccepted > row.total)
    )
      return block("l3-threshold");
    if (row.level === 4 && (row.total !== 200 || row.accepted < 180)) return block("l4-threshold");
    if (
      row.level === 5 &&
      (row.traced !== row.total ||
        row.delta === null ||
        !Number.isFinite(row.delta) ||
        row.delta <= 0)
    )
      return block("l5-evidence");
  }
  // The aggregate fixtures exercise thresholds. Observed adjudication additionally
  // needs independently verified per-case reports, chronological comparisons,
  // authorized scope and a revocation drill. This prototype does not resolve them.
  if (evidenceClass === "observed") return block("observed-cohort-integration-required");
  return {
    status: "fixture-pass",
    currentLevel: request.approvedLevel,
    candidateLevel: request.level,
    evidenceClass,
    digest: evidenceDigest(request),
    promotionAuthorized: false,
  } as const;
}
