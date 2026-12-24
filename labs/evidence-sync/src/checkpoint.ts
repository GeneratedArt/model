import { createHmac, timingSafeEqual } from "node:crypto";
import {
  canonicalize,
  classificationRank,
  type Classification,
  decodeUtf8,
  type EvidenceRecord,
  isPlainObject,
  serializeJsonl,
  type Sha256,
  sha256,
} from "@generatedart/contracts";
import type { DigestStore } from "@generatedart/evidence-store";

export type SyncErrorCode =
  | "checkpoint_conflict"
  | "damaged"
  | "digest_mismatch"
  | "no_checkpoint"
  | "not_admitted"
  | "stale_backup"
  | "target_not_empty"
  | "unauthenticated"
  | "unsupported_checkpoint";

export class SyncError extends Error {
  override readonly name = "SyncError";
  readonly code: SyncErrorCode;
  readonly digests: readonly Sha256[];
  constructor(code: SyncErrorCode, message: string, digests: readonly Sha256[] = []) {
    super(`${code}: ${message}`);
    this.code = code;
    this.digests = digests;
  }
}

/**
 * Private import interface. Digests prove that bytes are intact, not who vouched for them, so
 * a checkpoint also carries a proof made by the local side. The remote never holds the key.
 */
export interface Authenticator {
  prove(bytes: Uint8Array): string;
  verify(bytes: Uint8Array, proof: string): boolean;
}

/** Enough for the simulation. A real key's storage and rotation are not designed here. */
export function hmacAuthenticator(key: Uint8Array): Authenticator {
  const mac = (bytes: Uint8Array) =>
    createHmac("sha256", key)
      .update("generatedart:evidence-checkpoint/v1\n")
      .update(bytes)
      .digest();
  return {
    prove: (bytes) => mac(bytes).toString("hex"),
    verify: (bytes, proof) =>
      /^[0-9a-f]{64}$/.test(proof) && timingSafeEqual(mac(bytes), Buffer.from(proof, "hex")),
  };
}

export interface Checkpoint {
  readonly format: "generatedart:evidence-checkpoint";
  readonly version: 1;
  readonly seq: number;
  readonly createdAt: string;
  /** Record blobs in log order, because the last version of an ID is the current one. */
  readonly records: readonly Sha256[];
  readonly artifacts: readonly Sha256[];
  /** Records and artifacts left out of the backup. Restoring cannot bring them back. */
  readonly withheld: number;
}

/** Names one checkpoint. Kept outside the backup, it exposes a backup that was rolled back. */
export interface Head {
  readonly seq: number;
  readonly digest: Sha256;
}

export interface StoredCheckpoint {
  readonly bytes: Uint8Array;
  readonly proof: string;
}

/** Any place a checkpoint and its blobs can be read back from. */
export interface Backup {
  latest(): StoredCheckpoint | null;
  read(digest: Sha256): Uint8Array | null;
}

const isDigests = (value: unknown): value is Sha256[] =>
  Array.isArray(value) &&
  value.every((v) => typeof v === "string" && /^sha256:[0-9a-f]{64}$/.test(v)) &&
  new Set(value).size === value.length;

const KEYS = "artifacts,createdAt,format,records,seq,version,withheld";

/** Checks the proof before reading anything else. */
export function openCheckpoint(
  { bytes, proof }: StoredCheckpoint,
  authenticator: Authenticator,
): { checkpoint: Checkpoint; head: Head } {
  if (!authenticator.verify(bytes, proof)) {
    throw new SyncError("unauthenticated", "checkpoint has no valid proof");
  }
  const value: unknown = JSON.parse(decodeUtf8(bytes));
  if (
    !isPlainObject(value) ||
    Object.keys(value).sort().join() !== KEYS ||
    value["format"] !== "generatedart:evidence-checkpoint" ||
    value["version"] !== 1 ||
    !Number.isSafeInteger(value["seq"]) ||
    !Number.isSafeInteger(value["withheld"]) ||
    typeof value["createdAt"] !== "string" ||
    !isDigests(value["records"]) ||
    !isDigests(value["artifacts"])
  ) {
    throw new SyncError("unsupported_checkpoint", "unknown shape or version");
  }
  const checkpoint = value as unknown as Checkpoint;
  return { checkpoint, head: { seq: checkpoint.seq, digest: sha256(bytes) } };
}

export interface Source {
  readonly records: readonly EvidenceRecord[];
  readonly artifacts: DigestStore;
  /** Anything more restricted stays local. */
  readonly maxClassification: Classification;
  /** Artifacts that must not exist in any copy, for example after consent was withdrawn. */
  readonly withdrawn: ReadonlySet<Sha256>;
}

export interface Blob {
  readonly digest: Sha256;
  readonly kind: "record" | "artifact";
  readonly bytes: () => Uint8Array;
}

/** Artifacts a record vouches for. */
function artifactsOf(record: EvidenceRecord): Sha256[] {
  if (record.schema === "SourceRef") return [record.content.digest];
  if (record.schema !== "Receipt") return [];
  const { artifacts, patchDigest } = record;
  return [...artifacts.map((a) => a.digest), ...(patchDigest === null ? [] : [patchDigest])];
}

const identity = (record: EvidenceRecord) => `${record.project}/${record.id}`;

/**
 * Chooses what may leave this machine. Leaving out one record can change what another means:
 * an older version would look current, and a revoked claim would look approved. So all
 * versions of an ID stay together, and a withheld decision also withholds its target.
 */
export function plan(source: Source): { blobs: Blob[]; withheld: number } {
  const ceiling = classificationRank(source.maxClassification);
  const byDigest = new Map(source.records.map((record) => [record.digest, record]));
  const held = new Set<string>();
  const hold = (record: EvidenceRecord) => {
    if (held.has(identity(record))) return;
    held.add(identity(record));
    for (const version of source.records) {
      if (identity(version) !== identity(record) || version.schema !== "Decision") continue;
      const target = byDigest.get(version.target.digest);
      if (target !== undefined) hold(target);
    }
  };
  for (const record of source.records) {
    if (classificationRank(record.classification) > ceiling) hold(record);
  }

  const sent = source.records.filter((record) => !held.has(identity(record)));
  // An artifact is as restricted as the most restricted record that names it.
  const keep = new Set(
    source.records.filter((record) => held.has(identity(record))).flatMap(artifactsOf),
  );
  const local = source.artifacts.list();
  const named = new Set(sent.flatMap(artifactsOf));
  const artifacts = local.filter(
    (digest) => named.has(digest) && !keep.has(digest) && !source.withdrawn.has(digest),
  );
  const left = local.filter((d) => !artifacts.includes(d) && !source.withdrawn.has(d)).length;
  return {
    blobs: [
      ...sent.map((record) => {
        const bytes = Buffer.from(serializeJsonl([record]));
        return { digest: sha256(bytes), kind: "record" as const, bytes: () => bytes };
      }),
      ...artifacts.map((digest) => ({
        digest,
        kind: "artifact" as const,
        bytes: () => source.artifacts.get(digest),
      })),
    ],
    withheld: source.records.length - sent.length + left,
  };
}

/**
 * The next checkpoint, or null when the last one already says the same. `trusted` is the
 * newest checkpoint this machine knows it made.
 */
export function nextCheckpoint(
  { blobs, withheld }: ReturnType<typeof plan>,
  last: StoredCheckpoint | null,
  trusted: Head | null,
  createdAt: string,
  authenticator: Authenticator,
): { stored: StoredCheckpoint; head: Head; isNew: boolean } {
  const previous = last === null ? null : openCheckpoint(last, authenticator);
  requireFresh(previous?.head ?? null, trusted);
  const content = {
    records: blobs.filter((b) => b.kind === "record").map((b) => b.digest),
    artifacts: blobs.filter((b) => b.kind === "artifact").map((b) => b.digest),
    withheld,
  };
  if (last !== null && previous !== null) {
    const { records, artifacts, withheld: before } = previous.checkpoint;
    if (canonicalize({ records, artifacts, withheld: before }) === canonicalize(content)) {
      return { stored: last, head: previous.head, isNew: false };
    }
  }
  const checkpoint: Checkpoint = {
    format: "generatedart:evidence-checkpoint",
    version: 1,
    seq: (previous?.head.seq ?? 0) + 1,
    createdAt,
    ...content,
  };
  const bytes = Buffer.from(canonicalize(checkpoint));
  return {
    stored: { bytes, proof: authenticator.prove(bytes) },
    head: { seq: checkpoint.seq, digest: sha256(bytes) },
    isNew: true,
  };
}

/** Refuses a backup older than, or different from, the newest checkpoint known to exist. */
export function requireFresh(found: Head | null, trusted: Head | null): void {
  if (trusted === null) return;
  if (found === null || found.seq < trusted.seq) {
    throw new SyncError("stale_backup", "backup is older than the last known checkpoint");
  }
  if (found.seq === trusted.seq && found.digest !== trusted.digest) {
    throw new SyncError("checkpoint_conflict", "another checkpoint has the same number");
  }
}
