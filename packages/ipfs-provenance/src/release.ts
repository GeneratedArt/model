import { sha256 } from "@generatedart/contracts";
import { IpfsError } from "./errors.ts";
import { type Files, importDirectory, type Imported, type ImportParameters } from "./import.ts";
import { checkLayout, type ExpectedToken, type LayoutFinding } from "./layout.ts";
import { buildManifest } from "./manifest.ts";
import { assessAvailability, type Availability, type ProviderObservation } from "./providers.ts";
import { VerifiedReader } from "./resolve.ts";
import { readZip } from "./zip.ts";

/** One approved directory: the archive that was reviewed and the CID its contents must produce. */
export interface ApprovedRoot {
  archiveSha256: string;
  manifestDigest: string;
  parameters: ImportParameters;
  cid: string;
}

export interface ApprovedRelease {
  bundle: ApprovedRoot;
  /** Null until the post-mint metadata bundle is approved. */
  metadata: ApprovedRoot | null;
}

export type Revocation = "clear" | "revoked" | "unknown";

/** Turns a reviewed archive into an approval record. The archive digest and the CID stay separate. */
export function approve(archive: Uint8Array, parameters: ImportParameters): ApprovedRoot {
  const files = readZip(archive);
  return {
    archiveSha256: sha256(archive),
    manifestDigest: buildManifest(files).digest,
    parameters,
    cid: importDirectory(files, parameters).root,
  };
}

export interface Restored extends Imported {
  files: Files;
}

/**
 * Rebuilds the blocks from the approved archive without any provider. Every recorded digest must
 * match. Only an explicit `clear` proceeds, so revoked material is never repinned and an unknown
 * status stops for a person.
 */
export function restore(
  approved: ApprovedRoot,
  archive: Uint8Array,
  revocation: Revocation,
): Restored {
  if (revocation !== "clear") throw new IpfsError("recovery_refused", `revocation ${revocation}`);
  if (sha256(archive) !== approved.archiveSha256) {
    throw new IpfsError("recovery_refused", "archive digest");
  }
  const files = readZip(archive);
  if (buildManifest(files).digest !== approved.manifestDigest) {
    throw new IpfsError("recovery_refused", "file manifest");
  }
  const imported = importDirectory(files, approved.parameters);
  if (imported.root !== approved.cid) throw new IpfsError("recovery_refused", "root CID");
  return { ...imported, files };
}

export interface PublishedRelease {
  bundleCid: string;
  metadataCid: string | null;
}

interface Coverage extends PublishedRelease {
  renderer: string;
  tokens: ExpectedToken[];
}

export type IntegrityCode =
  | "bundle_cid_differs"
  | "metadata_cid_differs"
  | "metadata_cid_missing"
  | "metadata_not_approved"
  | "metadata_reuses_bundle"
  | "bytes_not_retrieved";

/** Five independent answers. None is derived from another, and there is no overall verdict. */
export interface ReleaseReport {
  /** What was checked. The answers below say nothing about any other CID or token. */
  subject: Coverage;
  integrity: { status: "verified" | "mismatch" | "unknown"; findings: IntegrityCode[] };
  /** Metadata for which no token was given was not checked, so the layout is then `unknown`. */
  layout: { status: "resolves" | "broken" | "unknown"; findings: LayoutFinding[] };
  availability: Availability;
  safety: "not_assessed";
  rights: { status: "granted" | "denied" | "not_assessed"; evidence: string | null };
  replay: "not_assessed";
}

export interface ReleaseInput {
  approved: ApprovedRelease;
  published: PublishedRelease;
  /** The contract's `rendererBase`, without a query. */
  renderer: string;
  tokens: ExpectedToken[];
  providers: ProviderObservation[];
  /** Carried through from the rights review (#7). This package never decides it. */
  rights?: { status: "granted" | "denied"; evidence: string };
}

const uniqueRoots = (p: PublishedRelease): string[] => [
  ...new Set([p.bundleCid, ...(p.metadataCid === null ? [] : [p.metadataCid])]),
];

export function reportRelease(input: ReleaseInput): ReleaseReport {
  const { approved, published, providers } = input;
  const availability = assessAvailability(uniqueRoots(published), providers);
  const good = availability.results.findIndex((r) => r.retrieval === "verified");
  const source = providers[good]?.getBlock ?? null;

  const differences: IntegrityCode[] = [];
  if (published.bundleCid !== approved.bundle.cid) differences.push("bundle_cid_differs");
  if (published.metadataCid === null && approved.metadata !== null)
    differences.push("metadata_cid_missing");
  if (published.metadataCid !== null) {
    if (published.metadataCid === published.bundleCid) differences.push("metadata_reuses_bundle");
    if (approved.metadata === null) differences.push("metadata_not_approved");
    else if (published.metadataCid !== approved.metadata.cid)
      differences.push("metadata_cid_differs");
  }
  const findings =
    source === null
      ? []
      : checkLayout(new VerifiedReader(source), {
          ...published,
          renderer: input.renderer,
          tokens: input.tokens,
        });
  const broken = findings.some((f) => f.code !== "scan_incomplete");
  const unchecked = published.metadataCid !== null && input.tokens.length === 0;
  return {
    subject: {
      bundleCid: published.bundleCid,
      metadataCid: published.metadataCid,
      renderer: input.renderer,
      tokens: input.tokens.map(({ tokenId, tokenHash }) => ({ tokenId, tokenHash })),
    },
    integrity: {
      status: differences.length > 0 ? "mismatch" : source === null ? "unknown" : "verified",
      findings: source === null ? [...differences, "bytes_not_retrieved"] : differences,
    },
    layout: {
      status: broken
        ? "broken"
        : source === null || unchecked || findings.length > 0
          ? "unknown"
          : "resolves",
      findings,
    },
    availability,
    safety: "not_assessed",
    rights: input.rights ?? { status: "not_assessed", evidence: null },
    replay: "not_assessed",
  };
}
