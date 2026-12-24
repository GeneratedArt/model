import type {
  CacheRows,
  FinalityEvidence,
  HashRead,
  IndexState,
} from "@generatedart/bench-indexer";
import type { ReleaseTrace } from "@generatedart/github-release";
import type { ReleaseReport } from "@generatedart/ipfs-provenance";

/**
 * The approved terms of one project. A local stand-in until ArtworkManifest v1 (#21) is available.
 * Amounts are decimal strings of wei, so they never pass through a floating-point number.
 */
export interface ApprovedTerms {
  repository: string;
  tag: string;
  slug: string;
  chainId: number;
  /** The artist's address, as approved outside the contract. */
  artist: string;
  editionSize: string;
  priceWei: string;
  royaltyBps: string;
  bundleCid: string;
  rendererBase: string;
}

/** The project's public getters, read at one block. */
export interface ContractRead {
  chainId: number;
  address: string;
  blockHash: string;
  slug: string;
  artist: string;
  editionSize: string;
  priceWei: string;
  royaltyBps: string;
  bundleCid: string;
  /** Null or "" while the contract's field is empty. `tokenURI` then points into the bundle. */
  metadataCid: string | null;
  rendererBase: string;
}

/** A local stand-in until the render receipt of #30 is available. */
export interface RenderReceipt {
  bundleCid: string;
  tokenHash: string;
  outputSha256: string;
  outcome: "pass" | "fail";
}

/**
 * What a person saw when they loaded the artwork and watched its requests. It settles only what the
 * dependency scan could not read, and only for this bundle. Like every ID here, the reviewer is
 * asserted and not proven.
 */
export interface LoadCheck {
  bundleCid: string;
  reviewer: string;
  checkedAt: string;
  outcome: "nothing_missing" | "file_missing";
  evidenceClass: "observed" | "synthetic";
}

export type Use = "display" | "mint" | "render" | "print";

/** A decision made by the rights review (#7). This package reads grants and never infers one. */
export interface UseGrant {
  id: string;
  bundleCid: string;
  use: Use;
  from: string;
  /** Null means that the grant states no end. */
  until: string | null;
  revoked: boolean;
}

export interface PhysicalRequest {
  id: string;
  contract: string;
  tokenId: string;
  requester: string;
  /** The collector signs outside this system. Only the verdict arrives here. */
  signature: "valid" | "invalid" | "not_checked";
  /** The block at which the requester's ownership was last checked. */
  at: { number: number; hash: string };
}

export interface EditionEvidence {
  asOf: string;
  /** What the caller says about the evidence that carries no label of its own. */
  evidenceClass: "observed" | "synthetic";
  terms: ApprovedTerms;
  /** Null for a project whose next edition is being considered. */
  tokenId: string | null;
  release: ReleaseTrace | null;
  /** Its `subject` names the CIDs and tokens it covers. It counts for nothing else. */
  artifact: ReleaseReport | null;
  loadChecks: LoadCheck[];
  contract: ContractRead | null;
  index: { state: IndexState; finality: FinalityEvidence[]; reads: HashRead[] } | null;
  /** The D1 cache. It is compared and never used to decide. */
  cache: CacheRows | null;
  render: RenderReceipt | null;
  grants: UseGrant[];
  requests: PhysicalRequest[];
}

export class TermsError extends Error {
  readonly field: string;

  constructor(field: string) {
    super(`invalid ${field}`);
    this.name = "TermsError";
    this.field = field;
  }
}

/** A canonical decimal uint256. Rejects signs, exponents, fractions and leading zeros. */
export function parseUint(value: string, field: string): bigint {
  if (!/^(?:0|[1-9]\d{0,77})$/.test(value) || BigInt(value) >= 1n << 256n) {
    throw new TermsError(field);
  }
  return BigInt(value);
}

export function parseInstant(value: string, field: string): number {
  const time = Date.parse(value);
  if (Number.isNaN(time) || new Date(time).toISOString() !== value) throw new TermsError(field);
  return time;
}
