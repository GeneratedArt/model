import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  type Claim,
  type Decision,
  type EvidenceRecord,
  parseJsonl,
  serializeJsonl,
  type Sha256,
  sha256,
} from "@generatedart/contracts";
import { DigestStore, writeAtomic } from "@generatedart/evidence-store";
import {
  type Authenticator,
  type Backup,
  type Head,
  openCheckpoint,
  requireFresh,
  SyncError,
} from "./checkpoint.ts";

/** What was withdrawn since the backup, from a source that is not the backup. */
export interface Revocations {
  readonly decisions: readonly Decision[];
  readonly withdrawn: ReadonlySet<Sha256>;
}

export interface RestoreOptions {
  readonly authenticator: Authenticator;
  /** Null when this machine no longer knows its last checkpoint. The result then says so. */
  readonly trusted: Head | null;
  /** Null when no list could be obtained. The result then says so. */
  readonly revocations: Revocations | null;
}

export interface Restored {
  readonly head: Head;
  readonly records: number;
  readonly artifacts: number;
  readonly withheld: number;
  readonly revoked: number;
  /**
   * Reasons the active claims may include something that is no longer approved. Do not use
   * the store for decisions until this is empty.
   */
  readonly unknown: readonly ("freshness" | "later_revocations")[];
}

/**
 * Restores into an empty directory. Every byte is checked before the record log is written,
 * and the log is written last and whole, so a directory without `records.jsonl` is not a
 * restored store. Running it again after an interruption continues.
 */
export function restore(backup: Backup, target: string, options: RestoreOptions): Restored {
  const log = join(target, "records.jsonl");
  if (existsSync(log)) throw new SyncError("target_not_empty", "target already has records");
  const latest = backup.latest();
  if (latest === null) throw new SyncError("no_checkpoint", "backup has no checkpoint");
  const { checkpoint, head } = openCheckpoint(latest, options.authenticator);
  requireFresh(head, options.trusted);

  mkdirSync(target, { recursive: true, mode: 0o700 });
  const objects = new DigestStore(join(target, "objects"));
  const withdrawn = options.revocations?.withdrawn ?? new Set();
  const damaged: Sha256[] = [];
  const read = (digest: Sha256): Uint8Array => {
    const bytes = backup.read(digest);
    if (bytes !== null && sha256(bytes) === digest) return bytes;
    damaged.push(digest);
    return new Uint8Array();
  };
  const artifacts = checkpoint.artifacts.filter((digest) => !withdrawn.has(digest));
  for (const digest of artifacts) {
    const bytes = objects.verify(digest) ? null : read(digest);
    if (bytes !== null && !damaged.includes(digest)) objects.put(bytes);
  }
  const lines = checkpoint.records.map(read);
  if (damaged.length > 0) {
    throw new SyncError("damaged", `${damaged.length} blobs are missing or damaged`, damaged);
  }
  // An earlier, interrupted run may have copied something withdrawn since.
  for (const digest of withdrawn) objects.delete(digest);

  const records = parseJsonl(Buffer.concat(lines));
  const known = new Set(records.map((record) => record.digest));
  const added = (options.revocations?.decisions ?? []).filter((d) => !known.has(d.digest));
  writeAtomic(log, serializeJsonl([...records, ...added]));
  return {
    head,
    records: records.length + added.length,
    artifacts: artifacts.length,
    withheld: checkpoint.withheld,
    revoked: added.length,
    unknown: [
      ...(options.trusted === null ? (["freshness"] as const) : []),
      ...(options.revocations === null ? (["later_revocations"] as const) : []),
    ],
  };
}

/**
 * Current claims that are approved, unexpired and not revoked at one instant. A revoked
 * digest stays revoked, so the order in which decisions are restored does not matter.
 */
export function activeClaims(records: readonly EvidenceRecord[], now: string): Claim[] {
  const current = new Map<string, EvidenceRecord>();
  const verdicts = new Map<Sha256, Decision>();
  const revoked = new Set<Sha256>();
  for (const record of records) {
    current.set(`${record.project}/${record.id}`, record);
    if (record.schema !== "Decision" || record.verdict === "abstain") continue;
    const { digest } = record.target;
    if (record.kind === "revocation" || record.verdict === "revoke") revoked.add(digest);
    const before = verdicts.get(digest);
    const wins =
      before === undefined ||
      record.createdAt > before.createdAt ||
      (record.createdAt === before.createdAt && record.verdict !== "approve");
    if (wins) verdicts.set(digest, record);
  }
  const live = (expiresAt: string | null) => expiresAt === null || expiresAt > now;
  return [...current.values()].filter((record): record is Claim => {
    if (record.schema !== "Claim" || record.status !== "approved") return false;
    const decision = verdicts.get(record.digest);
    return (
      live(record.expiresAt) &&
      !revoked.has(record.digest) &&
      decision?.verdict === "approve" &&
      live(decision.expiresAt)
    );
  });
}
