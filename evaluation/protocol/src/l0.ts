import {
  type Claim,
  ContractError,
  type EvidenceRecord,
  resolveEvidence,
  type SourceRef,
  verifyContent,
} from "@generatedart/contracts";

export interface ProvenanceReport {
  disposition: "met" | "not_met" | "incomplete";
  claims: number;
  /** Declared gaps. Counted apart, because a gap is honest and still not evidence. */
  gaps: number;
  resolved: number;
  /** Claims whose sources resolve but whose bytes nobody could read here. */
  bytesUnavailable: number;
  failures: { claimId: string; code: string }[];
}

/**
 * L0: every claim that is not a declared gap resolves to pinned sources whose bytes match.
 * `readSource` returns undefined when the bytes cannot be read, which is incomplete and not a pass.
 */
export function evaluateProvenance(
  records: EvidenceRecord[],
  readSource: (source: SourceRef) => Uint8Array | undefined,
): ProvenanceReport {
  const sources = new Map(
    records.filter((r): r is SourceRef => r.schema === "SourceRef").map((s) => [s.id, s]),
  );
  const claims = records.filter((r): r is Claim => r.schema === "Claim");
  const report: ProvenanceReport = {
    disposition: "met",
    claims: claims.length,
    gaps: 0,
    resolved: 0,
    bytesUnavailable: 0,
    failures: [],
  };
  for (const claim of claims) {
    if (claim.kind === "gap") {
      report.gaps += 1;
      continue;
    }
    try {
      const unread = resolveEvidence(claim, (id) => sources.get(id)).filter((source) => {
        const bytes = readSource(source);
        if (bytes !== undefined) verifyContent(source, bytes);
        return bytes === undefined;
      });
      if (unread.length > 0) report.bytesUnavailable += 1;
      else report.resolved += 1;
    } catch (error) {
      if (!(error instanceof ContractError)) throw error;
      report.failures.push({ claimId: claim.id, code: error.code });
    }
  }
  if (report.failures.length > 0) report.disposition = "not_met";
  else if (report.bytesUnavailable > 0 || report.claims === report.gaps) {
    report.disposition = "incomplete";
  }
  return report;
}
