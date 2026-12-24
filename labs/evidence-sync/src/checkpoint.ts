import { createHmac, timingSafeEqual } from "node:crypto";
import {
  canonicalize,
  classificationRank,
  type Classification,
  decodeUtf8,
  type EvidenceRecord,
  isPlainObject,
  parseJsonl,
  serializeJsonl,
  type Sha256,
  sha256,
} from "@generatedart/contracts";
import type { DigestStore } from "@generatedart/evidence-store";

export type SyncErrorCode =
  | "checkpoint_conflict"
  | "invalid_source"
  | "damaged"
  | "digest_mismatch"
  | "missing_locally"
  | "no_checkpoint"
  | "not_admitted"
  | "not_a_revocation"
  | "not_an_artifact"
  | "stale_backup"
  | "target_not_empty"
  | "unauthenticated"
  | "unsupported_checkpoint"
  | "withdrawn";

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
  if (key.byteLength < 32) throw new RangeError("the key needs at least 32 bytes");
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
  /** Every artifact withdrawn so far. Later checkpoints keep the list. */
  readonly withdrawn: readonly Sha256[];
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
  /** The highest checkpoint number in use, readable or not. */
  lastSeq(): number;
  /** Whether the copy was removed on purpose after the checkpoint. The backup's own word. */
  isWithdrawn(digest: Sha256): boolean;
  read(digest: Sha256): Uint8Array | null;
}

const isDigests = (value: unknown): value is Sha256[] =>
  Array.isArray(value) &&
  value.every((v) => typeof v === "string" && /^sha256:[0-9a-f]{64}$/.test(v)) &&
  new Set(value).size === value.length;

const KEYS = "artifacts,createdAt,format,records,seq,version,withdrawn,withheld";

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
    !isDigests(value["artifacts"]) ||
    !isDigests(value["withdrawn"])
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

export interface Plan {
  readonly blobs: readonly Blob[];
  readonly withheld: number;
  readonly withdrawn: readonly Sha256[];
  /** Every artifact in the local store, sent or not. */
  readonly local: ReadonlySet<Sha256>;
  /** Every local record as a blob, sent or not, in log order. */
  readonly localRecords: readonly Sha256[];
}

export interface PublishOptions {
  /** The newest checkpoint this machine knows it made. */
  readonly trusted: Head | null;
  /**
   * Declares the local store right and the backup wrong: damaged, rolled back or written by
   * someone with other records. The new checkpoint replaces it, whatever it says.
   */
  readonly rebuild?: boolean;
}

/** Artifacts a record vouches for. */
function artifactsOf(record: EvidenceRecord): Sha256[] {
  if (record.schema === "SourceRef") return [record.content.digest];
  if (record.schema !== "Receipt") return [];
  const { artifacts, patchDigest } = record;
  return [...artifacts.map((a) => a.digest), ...(patchDigest === null ? [] : [patchDigest])];
}

const identity = (record: EvidenceRecord) => `${record.project}/${record.id}`;

/** Every string inside a record, which includes each ID and digest it refers to. */
function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap(strings);
}

/**
 * Records are withdrawn by a revocation. Accepting their digests as withdrawn artifacts would
 * change nothing, and the caller would believe the content was gone.
 */
export function requireArtifacts(
  withdrawn: ReadonlySet<Sha256>,
  records: readonly EvidenceRecord[],
): void {
  const wrong = records
    .flatMap((record) => [record.digest, sha256(serializeJsonl([record]))])
    .filter((digest) => withdrawn.has(digest));
  if (wrong.length > 0) {
    throw new SyncError("not_an_artifact", "a record cannot be withdrawn as an artifact", wrong);
  }
}

/**
 * `RecordLog` refuses both of these, but a source need not come from one. An older version
 * placed after a newer one would become current, and could bring back a revoked claim. Of two
 * versions with the same time, nothing says which is current.
 */
export function requireLogOrder(records: readonly EvidenceRecord[]): void {
  if (new Set(records.map((record) => record.digest)).size < records.length) {
    throw new SyncError("invalid_source", "a record is listed twice");
  }
  const newest = new Map<string, string>();
  for (const record of records) {
    if (record.createdAt <= (newest.get(identity(record)) ?? "")) {
      throw new SyncError("invalid_source", "a version is not newer than the one before it");
    }
    newest.set(identity(record), record.createdAt);
  }
}

/**
 * Chooses what may leave this machine. Leaving out one record can change what another means:
 * an older version would look current, and a revoked claim would look approved. So these stay
 * together with a withheld record: all versions of its ID, the target of a withheld decision,
 * and every record that refers to it. A decision also stays if its target artifact does, and a
 * claim if its source is not here, because nobody can say how restricted that source is.
 */
export function plan(source: Source): Plan {
  requireArtifacts(source.withdrawn, source.records);
  requireLogOrder(source.records);
  const ceiling = classificationRank(source.maxClassification);
  const byDigest = new Map(source.records.map((record) => [record.digest, record]));
  const texts = new Map(source.records.map((record) => [record, new Set(strings(record))]));
  /** The records that hold a string. Links are such strings: an ID or a digest. */
  const mentioning = new Map<string, EvidenceRecord[]>();
  for (const [record, all] of texts) {
    for (const text of all) {
      const others = mentioning.get(text);
      if (others === undefined) mentioning.set(text, [record]);
      else others.push(record);
    }
  }
  const held = new Set<EvidenceRecord>();
  /** What a withheld record names and no record is. An artifact is as restricted as that. */
  const keep = new Set<string>();
  const hold = (records: readonly EvidenceRecord[]) => {
    records.forEach((record) => held.add(record));
  };
  /** Once for each ID or digest, or many versions of one ID would take quadratic time. */
  const holdMentioning = (link: string) => {
    hold(mentioning.get(link) ?? []);
    mentioning.delete(link);
  };
  hold(
    source.records.filter(
      (record) =>
        classificationRank(record.classification) > ceiling ||
        (record.schema === "Claim" && record.evidence.some((e) => !byDigest.has(e.sourceDigest))),
    ),
  );
  // Iterating a set also visits what is added on the way, so each record is handled once.
  for (const record of held) {
    holdMentioning(record.digest);
    // Includes its other versions, which hold the same ID.
    holdMentioning(record.id);
    if (record.schema === "Decision") {
      const target = byDigest.get(record.target.digest);
      if (target !== undefined) hold([target]);
    }
    for (const text of texts.get(record) ?? []) {
      if (!/^sha256:/.test(text) || byDigest.has(text) || keep.has(text)) continue;
      keep.add(text);
      const users = mentioning.get(text) ?? [];
      hold(users.filter((user) => user.schema === "Decision" && user.target.digest === text));
    }
  }

  const sent = source.records.filter((record) => !held.has(record));
  const local = source.artifacts.list();
  const named = new Set(sent.flatMap(artifactsOf));
  const artifacts = local.filter(
    (digest) => named.has(digest) && !keep.has(digest) && !source.withdrawn.has(digest),
  );
  const withdrawn = local.filter((digest) => source.withdrawn.has(digest)).length;
  const left = local.length - artifacts.length - withdrawn;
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
    withdrawn: [...source.withdrawn].sort(),
    local: new Set(local),
    localRecords: source.records.map((record) => sha256(serializeJsonl([record]))),
  };
}

/**
 * Reads back what a checkpoint will name, the way `restore` does. A backup that cannot be
 * restored must fail here, while the original still exists.
 */
export function requireRestorable(planned: Plan, backup: Pick<Backup, "read">): void {
  const damaged: Sha256[] = [];
  const lines: Uint8Array[] = [];
  for (const { digest, kind } of planned.blobs) {
    const bytes = backup.read(digest);
    if (bytes === null || sha256(bytes) !== digest) damaged.push(digest);
    else if (kind === "record") lines.push(bytes);
  }
  if (damaged.length > 0) {
    throw new SyncError("damaged", "the copy does not read back", damaged);
  }
  parseJsonl(Buffer.concat(lines));
}

/**
 * The next checkpoint, or the last one if that already says the same. A writer that does not
 * know the last checkpoint could undo it, for example a revocation. So the writer must have
 * every record in it, in the same order. It may withhold one that was sent before only if it
 * trusts exactly that checkpoint.
 */
export function nextCheckpoint(
  planned: Plan,
  backup: Pick<Backup, "latest" | "lastSeq">,
  { trusted, rebuild = false }: PublishOptions,
  createdAt: string,
  authenticator: Authenticator,
): { stored: StoredCheckpoint; head: Head; isNew: boolean } {
  let last: StoredCheckpoint | null = null;
  let previous: ReturnType<typeof openCheckpoint> | null = null;
  try {
    last = backup.latest();
    previous = last === null ? null : openCheckpoint(last, authenticator);
  } catch (error) {
    if (!rebuild || !(error instanceof SyncError)) throw error;
  }
  const digests = (kind: Blob["kind"]) =>
    planned.blobs.filter((b) => b.kind === kind).map((b) => b.digest);
  const before = previous?.checkpoint;
  const content = {
    records: digests("record"),
    artifacts: digests("artifact"),
    withheld: planned.withheld,
    withdrawn: [...new Set([...planned.withdrawn, ...(before?.withdrawn ?? [])])].sort(),
  };
  const returned = content.artifacts.filter((digest) => before?.withdrawn.includes(digest));
  if (returned.length > 0) {
    throw new SyncError("withdrawn", "the withdrawal list is older than the backup", returned);
  }
  if (!rebuild) {
    requireFresh(previous?.head ?? null, trusted);
    if (before !== undefined) {
      // Trusting the last checkpoint does not show that the log is still whole.
      const known = previous?.head.digest === trusted?.digest;
      const here = known ? planned.localRecords : content.records;
      const inBackup = new Set(before.records);
      const kept = here.filter((digest) => inBackup.has(digest));
      if (kept.length < before.records.length) {
        throw new SyncError("checkpoint_conflict", "the backup has records this store lacks");
      }
      // The last version of an ID is the current one, so another order means something else.
      if (kept.some((digest, i) => digest !== before.records[i])) {
        throw new SyncError("checkpoint_conflict", "the backup has these records in another order");
      }
      const lost = before.artifacts.filter(
        (digest) => !planned.local.has(digest) && !content.withdrawn.includes(digest),
      );
      if (lost.length > 0) {
        throw new SyncError("missing_locally", "restore these or withdraw them", lost);
      }
    }
  }
  if (
    last !== null &&
    previous !== null &&
    (!rebuild || trusted?.digest === previous.head.digest)
  ) {
    const { records, artifacts, withheld, withdrawn } = previous.checkpoint;
    if (canonicalize({ records, artifacts, withheld, withdrawn }) === canonicalize(content)) {
      return { stored: last, head: previous.head, isNew: false };
    }
  }
  const checkpoint: Checkpoint = {
    format: "generatedart:evidence-checkpoint",
    version: 1,
    seq: Math.max(previous?.head.seq ?? 0, trusted?.seq ?? 0, backup.lastSeq()) + 1,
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
