import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  type Claim,
  ContractError,
  type Decision,
  type EvidenceRecord,
  parseJsonl,
  resolveEvidence,
  serializeJsonl,
  type Sha256,
  sha256,
  isTimestamp,
  validateRecord,
} from "@generatedart/contracts";
import { DigestStore, openDataDir, writeAtomic } from "@generatedart/evidence-store";
import {
  type Authenticator,
  type Backup,
  type Head,
  openCheckpoint,
  requireArtifacts,
  requireFresh,
  requireLogOrder,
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
  /** Optional publication guard, checked before staging and again before committing the log. */
  readonly current?: () => boolean;
}

export interface Restored {
  readonly head: Head;
  readonly records: number;
  readonly artifacts: number;
  readonly withheld: number;
  readonly revoked: number;
  /**
   * Artifacts the backup says were withdrawn after its checkpoint. Only the backup says so,
   * so compare them with the withdrawal list.
   */
  readonly withdrawnSince: readonly Sha256[];
  /**
   * Reasons the active claims may include something that is no longer approved. Do not use
   * the store for decisions until this is empty.
   */
  readonly unknown: readonly ("freshness" | "later_revocations")[];
}

/** Anything that could activate a claim does not belong on a revocation list. */
function onlyRevocations(decisions: readonly Decision[]): Decision[] {
  if (decisions.some((d) => d.kind !== "revocation" || d.verdict !== "revoke")) {
    throw new SyncError("not_a_revocation", "the revocation list has another kind of decision");
  }
  return [...new Map(decisions.map((d) => [d.digest, d])).values()];
}

/**
 * Adds each record after the older versions of its ID and before the newer ones, which is the
 * only order that a log or a later publish accepts. An older version still revokes its target.
 */
function merge(records: readonly EvidenceRecord[], added: readonly Decision[]): EvidenceRecord[] {
  const merged = [...records];
  for (const one of added) {
    const newer = merged.findIndex(
      (r) => r.id === one.id && r.project === one.project && r.createdAt > one.createdAt,
    );
    merged.splice(newer < 0 ? merged.length : newer, 0, one);
  }
  return merged;
}

/** What an interrupted restore can leave behind. */
const LEFTOVER = /^(objects|records\.jsonl\.[0-9a-f-]{36}\.tmp)$/;

/**
 * Restores into an empty directory. Every byte is checked before the record log is written,
 * and the log is written last and whole, so a directory without `records.jsonl` is not a
 * restored store. Running it again after an interruption continues.
 */
function requireCurrent(options: Pick<RestoreOptions, "current">): void {
  let current = options.current === undefined;
  try {
    if (options.current !== undefined) current = (options.current() as unknown) === true;
  } catch {
    current = false;
  }
  if (!current) {
    throw new SyncError("stale_restore_authority", "restore authority is unavailable or changed");
  }
}

export function restoreTrusted(
  backup: Backup,
  target: string,
  options: RestoreOptions & { readonly current: () => boolean },
): Restored {
  if (
    options.trusted === null ||
    options.revocations === null ||
    typeof options.current !== "function"
  ) {
    throw new SyncError(
      "stale_restore_authority",
      "restore needs the trusted checkpoint and current withdrawals",
    );
  }
  return restore(backup, target, options);
}

export function restore(backup: Backup, target: string, options: RestoreOptions): Restored {
  requireCurrent(options);
  const log = join(target, "records.jsonl");
  if (existsSync(target) && !readdirSync(target).every((name) => LEFTOVER.test(name))) {
    throw new SyncError("target_not_empty", "target already has other files");
  }
  const revocations = onlyRevocations(options.revocations?.decisions ?? []);
  const latest = backup.latest();
  if (latest === null) throw new SyncError("no_checkpoint", "backup has no checkpoint");
  const { checkpoint, head } = openCheckpoint(latest, options.authenticator);
  requireFresh(head, options.trusted);

  openDataDir(target);
  const objects = new DigestStore(join(target, "objects"));
  const withdrawn = new Set([...(options.revocations?.withdrawn ?? []), ...checkpoint.withdrawn]);
  const foreign = objects
    .list()
    .filter((digest) => !checkpoint.artifacts.includes(digest) && !withdrawn.has(digest));
  if (foreign.length > 0) {
    throw new SyncError("target_not_empty", "target has artifacts of another store", foreign);
  }
  const withdrawnSince: Sha256[] = [];
  const damaged: Sha256[] = [];
  const read = (digest: Sha256): Uint8Array => {
    const bytes = backup.read(digest);
    if (bytes !== null && sha256(bytes) === digest) return bytes;
    damaged.push(digest);
    return new Uint8Array();
  };
  const artifacts = checkpoint.artifacts.filter((digest) => !withdrawn.has(digest));
  for (const digest of artifacts) {
    if (backup.isWithdrawn(digest)) {
      // A withdrawal that was interrupted before the next checkpoint must not cost the backup.
      withdrawnSince.push(digest);
      objects.delete(digest);
      continue;
    }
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
  requireArtifacts(withdrawn, records);
  const known = new Set(records.map((record) => record.digest));
  const added = revocations.filter((d) => !known.has(d.digest));
  const merged = merge(records, added);
  // A log that a later publish refuses would leave this machine without a backup.
  requireLogOrder(merged);
  requireCurrent(options);
  writeAtomic(log, serializeJsonl(merged));
  return {
    head,
    records: records.length + added.length,
    artifacts: artifacts.length - withdrawnSince.length,
    withdrawnSince,
    withheld: checkpoint.withheld,
    revoked: added.length,
    unknown: [
      ...(options.trusted === null ? (["freshness"] as const) : []),
      ...(options.revocations === null ? (["later_revocations"] as const) : []),
    ],
  };
}

/**
 * Current claims that are approved, unexpired and not revoked at one instant, and whose
 * sources are present and unchanged. A revoked digest stays revoked, so the order in which
 * decisions are restored does not matter. Only a review or an admission approves, while any
 * kind of decision can reject. Principals are compared by name, not authenticated.
 */
export function activeClaims(
  records: readonly EvidenceRecord[],
  now: string,
  withdrawn: ReadonlySet<Sha256> = new Set(),
): Claim[] {
  return selectClaims(records, now, withdrawn);
}

export interface Readmission {
  readonly project: string;
  readonly purpose: string;
  readonly at: string;
  readonly withdrawn: ReadonlySet<Sha256>;
  /** Decisions from an independently maintained authority, including later withdrawals. */
  readonly decisions: readonly Decision[];
  /** Resolve the exact record against the host's evidence and current purpose grants. */
  readonly permits: (record: EvidenceRecord, purpose: string, at: string) => boolean;
  readonly current: () => boolean;
}

/** Serving projection for a trusted restore. Remote bytes alone never establish an approval. */
export function verifiedActiveClaims(
  records: readonly EvidenceRecord[],
  authority: Readmission,
): Claim[] {
  const { project, purpose, at, current, permits, withdrawn } = authority;
  if (typeof current !== "function" || !isTimestamp(at) || !/^[a-z][a-z0-9-]{0,62}$/.test(purpose))
    throw new SyncError("stale_restore_authority", "readmission needs a valid purpose and clock");
  requireCurrent({ current });
  const scoped = records
    .map((record) => validateRecord(record))
    .filter((record) => record.project === project);
  requireLogOrder(scoped);
  const decisionList = onlyRevocations(authority.decisions).map((record) => validateRecord(record));
  const permitted = (record: EvidenceRecord) => {
    try {
      return record.project === project && (permits(record, purpose, at) as unknown) === true;
    } catch {
      return false;
    }
  };
  if (decisionList.some((record) => !permitted(record)))
    throw new SyncError("stale_restore_authority", "current revocation could not be authenticated");
  const active = selectClaims([...scoped, ...decisionList], at, new Set(withdrawn), permitted);
  requireCurrent({ current });
  return active;
}

function selectClaims(
  records: readonly EvidenceRecord[],
  now: string,
  withdrawn: ReadonlySet<Sha256>,
  permitted?: (record: EvidenceRecord) => boolean,
): Claim[] {
  const current = new Map<string, EvidenceRecord>();
  const verdicts = new Map<string, Decision>();
  const revoked = new Set<string>();
  for (const record of records) {
    current.set(`${record.project}/${record.id}`, record);
    if (
      record.schema !== "Decision" ||
      record.verdict === "abstain" ||
      permitted?.(record) === false
    )
      continue;
    const { digest } = record.target;
    const key = `${record.project}/${digest}`;
    if (record.kind === "revocation" || record.verdict === "revoke") revoked.add(key);
    if (record.verdict === "approve") {
      // Promoting a patch or opening a gate is no judgement of a claim.
      if (record.kind !== "review" && record.kind !== "admission") continue;
      if (record.createdAt > now) continue;
    }
    const before = verdicts.get(key);
    const wins =
      before === undefined ||
      record.createdAt > before.createdAt ||
      (record.createdAt === before.createdAt && record.verdict !== "approve");
    if (wins) verdicts.set(key, record);
  }
  const byDigest = new Map(
    [...current.values()].map((record) => [`${record.project}/${record.digest}`, record]),
  );
  const live = (expiresAt: string | null) => expiresAt === null || expiresAt > now;
  function approved(record: Claim) {
    const key = `${record.project}/${record.digest}`;
    const decision = verdicts.get(key);
    return (
      record.status === "approved" &&
      live(record.expiresAt) &&
      !revoked.has(key) &&
      decision?.verdict === "approve" &&
      decision.decidedBy.id !== record.provenance.producer &&
      live(decision.expiresAt) &&
      (permitted === undefined ||
        (decision.target.authoredBy === record.provenance.producer &&
          permitted(record) &&
          record.evidence.length > 0 &&
          record.evidence.every(({ sourceId, sourceDigest }) =>
            decision.evidence.some(({ id, digest }) => id === sourceId && digest === sourceDigest),
          )))
    );
  }
  const verifiedLineage = new Map<string, boolean>();
  function sourceIsCurrent(source: EvidenceRecord, path = new Set<string>()): boolean {
    const key = `${source.project}/${source.digest}`;
    if (revoked.has(key) || path.has(key) || path.size >= 64) return false;
    const cached = verifiedLineage.get(key);
    if (cached !== undefined) return cached;
    if (
      permitted !== undefined &&
      (source.createdAt > now ||
        !permitted(source) ||
        (source.schema === "Claim" && !approved(source)))
    )
      return false;
    if (
      source.schema === "SourceRef" &&
      (withdrawn.has(source.content.digest) ||
        revoked.has(`${source.project}/${source.content.digest}`))
    )
      return false;
    path.add(key);
    const derived = source.provenance.derivedFrom.every((digest) => {
      const parent = byDigest.get(`${source.project}/${digest}`);
      return parent !== undefined && sourceIsCurrent(parent, path);
    });
    const valid = derived && (source.schema !== "Claim" || isSupported(source, path));
    path.delete(key);
    if (valid) verifiedLineage.set(key, true);
    return valid;
  }

  function isSupported(claim: Claim, path?: Set<string>) {
    try {
      resolveEvidence(claim, (id) => {
        const source = current.get(`${claim.project}/${id}`);
        return source?.schema === "SourceRef" && sourceIsCurrent(source, path) ? source : undefined;
      });
      return true;
    } catch (error) {
      if (error instanceof ContractError) return false;
      throw error;
    }
  }
  return [...current.values()].filter((record): record is Claim => {
    return record.schema === "Claim" && approved(record) && sourceIsCurrent(record);
  });
}
