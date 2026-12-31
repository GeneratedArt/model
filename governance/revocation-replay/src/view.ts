import { structuredDigest } from "../../../packages/contracts/src/index.ts";
import { RIGHTS_PURPOSES, type Purpose } from "../../rights/src/index.ts";
import { sameHead, type Authority, type GrantRef, type Replay } from "./journal.ts";

export const ARTIFACT_KINDS = [
  "source",
  "chunk",
  "vector",
  "cache",
  "lesson",
  "thumbnail",
  "candidate-set",
  "render-packet",
  "evaluation-receipt",
  "sound-stem",
  "draft",
  "fingerprint",
  "split",
] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

export interface Artifact {
  readonly id: string;
  readonly kind: ArtifactKind;
  readonly purpose: Purpose;
  readonly grants: readonly GrantRef[];
  /** Every group is required. Multiple parents in one group are independent alternatives. */
  readonly requires: readonly (readonly string[])[];
}

export interface Snapshot {
  readonly version: number;
  readonly project: string;
  readonly artifacts: readonly Artifact[];
}

function visibility(snapshot: Snapshot, view: Replay, purpose: Purpose): Set<string> {
  const kept = new Set<string>();
  for (const artifact of snapshot.artifacts) {
    if (
      artifact.purpose !== purpose ||
      (artifact.grants.length === 0 && artifact.requires.length === 0)
    )
      continue;
    if (
      artifact.grants.every(
        (grant) => grant.purpose === purpose && view.permission(grant) === "eligible",
      ) &&
      artifact.requires.every((group) => group.some((parent) => kept.has(parent)))
    ) {
      kept.add(artifact.id);
    }
  }
  return kept;
}

export function snapshotDigest(snapshot: Snapshot): string {
  return structuredDigest("revocation-derivation-snapshot/1", snapshot);
}

export function restoreView(
  snapshot: Snapshot,
  trustedSnapshot: string,
  source: Authority,
  at: string,
) {
  const start = source(at);
  if (
    snapshot.version !== 1 ||
    snapshot.project !== start.head.project ||
    !Array.isArray(snapshot.artifacts) ||
    snapshot.artifacts.length > 10_000
  ) {
    throw new Error("invalid_revocation_snapshot");
  }
  if (snapshotDigest(snapshot) !== trustedSnapshot) throw new Error("revocation_snapshot_digest");
  // Serialize metadata only. Every dependency must already exist, which excludes cycles.
  const stored = structuredClone(snapshot);
  const known = new Set<string>();
  for (const artifact of stored.artifacts) {
    if (
      !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u.test(artifact.id) ||
      known.has(artifact.id) ||
      !ARTIFACT_KINDS.includes(artifact.kind) ||
      !RIGHTS_PURPOSES.includes(artifact.purpose) ||
      !Array.isArray(artifact.grants) ||
      artifact.grants.length > 64 ||
      !Array.isArray(artifact.requires) ||
      artifact.requires.length > 64 ||
      artifact.requires.some(
        (group) =>
          !Array.isArray(group) ||
          group.length === 0 ||
          group.length > 64 ||
          group.some((parent: string) => !known.has(parent)),
      )
    )
      throw new Error("invalid_revocation_snapshot");
    known.add(artifact.id);
  }

  function report(at: string, purpose: Purpose) {
    const current = source(at);
    const permitted = visibility(stored, current, purpose);
    const total = stored.artifacts.filter((artifact) => artifact.purpose === purpose).length;
    return {
      epoch: current.head.epoch,
      permitted: permitted.size,
      quarantined: total - permitted.size,
    };
  }

  function read<T>(id: string, purpose: Purpose, now: () => string, load: () => T): T | null {
    const before = source(now());
    if (!visibility(stored, before, purpose).has(id)) return null;
    const value = load();
    const after = source(now());
    return sameHead(before.head, after.head) &&
      (before.at === after.at || visibility(stored, after, purpose).has(id))
      ? value
      : null;
  }

  async function complete<T>(
    ids: readonly string[],
    purpose: Purpose,
    now: () => string,
    produce: () => Promise<T>,
  ): Promise<T | null> {
    const before = source(now());
    const allowed = visibility(stored, before, purpose);
    if (ids.length === 0 || !ids.every((id) => allowed.has(id))) return null;
    const result = await produce();
    const after = source(now());
    if (!sameHead(before.head, after.head)) return null;
    if (before.at !== after.at) {
      const current = visibility(stored, after, purpose);
      if (!ids.every((id) => current.has(id))) return null;
    }
    return result;
  }

  return { report, read, complete };
}
