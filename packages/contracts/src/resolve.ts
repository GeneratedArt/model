import { sha256 } from "./canonical.ts";
import { ContractError } from "./errors.ts";
import type { Claim, Classification, SourceRef } from "./generated/records.ts";
import { computeRecordDigest } from "./validate.ts";

export const CLASSIFICATIONS = ["public", "internal", "private", "restricted"] as const;

export function classificationRank(value: Classification): number {
  return CLASSIFICATIONS.indexOf(value);
}

/** The most restrictive of the given classifications. Empty input is `public`. */
export function maxClassification(values: Iterable<Classification>): Classification {
  let rank = 0;
  for (const value of values) rank = Math.max(rank, classificationRank(value));
  return CLASSIFICATIONS[rank] ?? "restricted";
}

export type SourceLookup = (sourceId: string) => SourceRef | undefined;

/**
 * Resolves every evidence link of a claim. Fails if any source is absent, has changed since
 * the claim was made, belongs to another project, or is more restricted than the claim.
 */
export function resolveEvidence(claim: Claim, lookup: SourceLookup): SourceRef[] {
  return claim.evidence.map((link, i) => {
    const path = `/evidence/${i}`;
    const source = lookup(link.sourceId);
    if (source?.id !== link.sourceId) {
      throw new ContractError("unresolved_reference", "source is not available", path);
    }
    if (computeRecordDigest(source) !== source.digest) {
      throw new ContractError("digest_mismatch", "source does not match its own digest", path);
    }
    if (source.digest !== link.sourceDigest) {
      throw new ContractError("stale_reference", "source changed after the claim was made", path);
    }
    if (source.project !== claim.project) {
      throw new ContractError("project_mismatch", "source belongs to another project", path);
    }
    if (classificationRank(source.classification) > classificationRank(claim.classification)) {
      throw new ContractError(
        "classification_violation",
        "claim is less restricted than its source",
        path,
      );
    }
    if (
      claim.provenance.evidenceClass === "observed" &&
      source.provenance.evidenceClass === "synthetic"
    ) {
      throw new ContractError(
        "semantic_violation",
        "an observed claim cannot rest on synthetic evidence",
        path,
      );
    }
    return source;
  });
}

/** Confirms that bytes read from the source location are the bytes the record describes. */
export function verifyContent(source: SourceRef, bytes: Uint8Array): void {
  if (bytes.byteLength !== source.content.byteLength || sha256(bytes) !== source.content.digest) {
    throw new ContractError(
      "content_mismatch",
      "located bytes do not match the record",
      "/content",
    );
  }
}

/**
 * Bytes of an inclusive 1-based line range, terminators included. This is what a git
 * SourceRef with line numbers digests. An out-of-range request fails.
 */
export function sliceLines(bytes: Uint8Array, startLine: number, endLine: number): Uint8Array {
  const starts = [0];
  bytes.forEach((byte, i) => {
    if (byte === 0x0a && i + 1 < bytes.length) starts.push(i + 1);
  });
  const start = starts[startLine - 1];
  if (start === undefined || endLine < startLine || endLine > starts.length || bytes.length === 0) {
    throw new ContractError("unresolved_reference", "line range is outside the file");
  }
  return bytes.subarray(start, starts[endLine] ?? bytes.length);
}
