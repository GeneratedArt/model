import { JsonlError, parseJsonl, type Sha256, sha256 } from "@generatedart/contracts";
import {
  type Authenticator,
  type Backup,
  type Blob,
  type Head,
  nextCheckpoint,
  openCheckpoint,
  plan,
  type PublishOptions,
  type Source,
  SyncError,
} from "./checkpoint.ts";
import type { SimulatedRemote } from "./remote.ts";

const blobKey = (digest: Sha256) => `blobs/${digest.slice(7)}`;
const checkpointKey = (digest: Sha256) => `checkpoints/${digest.slice(7)}`;

/** Leaves the right bytes under the key, whatever was there. */
function store(remote: SimulatedRemote, key: string, digest: Sha256, bytes: Uint8Array): void {
  if (sha256(bytes) !== digest) throw new SyncError("digest_mismatch", "local copy is damaged");
  if (remote.put(key, bytes)) return;
  const found = remote.get(key);
  if (found !== null && sha256(found) === digest) return;
  // Someone else may repair it first. Then this write is refused and theirs is checked.
  if (!remote.put(key, bytes, found) && sha256(remote.get(key) ?? "") !== digest) {
    throw new SyncError("damaged", "remote copy could not be repaired", [digest]);
  }
}

/**
 * Sends what is missing. Bytes come first, then the metadata row, then the message, so any
 * interruption leaves something a later run recognises and finishes. Run it again after any
 * failure, a lost queue or a dead letter. With `verify`, it also re-reads what was already
 * admitted and repairs damage.
 */
export function push(source: Source, remote: SimulatedRemote, { verify = false } = {}): void {
  // Checks the withdrawal list before anything is deleted.
  const { blobs } = plan(source);
  for (const digest of source.withdrawn) withdraw(remote, digest);
  const state = new Map(
    remote.query("SELECT digest, state FROM blobs").map((row) => [row["digest"], row["state"]]),
  );
  const pushBlob = ({ digest, kind, bytes }: Blob) => {
    // Sent by a caller whose withdrawal list is out of date. `publish` reports it.
    if (state.get(digest) === "withdrawn") return;
    const admitted = state.get(digest) === "admitted";
    if (admitted && !verify) return;
    const content = bytes();
    store(remote, blobKey(digest), digest, content);
    if (admitted) return;
    remote.batch([
      `INSERT INTO blobs (digest, kind, byte_length, state) VALUES (?, ?, ?, 'pending')
       ON CONFLICT (digest) DO NOTHING`,
      digest,
      kind,
      content.byteLength,
    ]);
    remote.send(digest);
  };
  blobs.forEach(pushBlob);
}

/**
 * The row changes first and never changes back, so neither a message in flight nor a slower
 * push can admit the artifact again.
 */
function withdraw(remote: SimulatedRemote, digest: Sha256): void {
  remote.batch(
    [
      `INSERT INTO blobs (digest, kind, byte_length, state) VALUES (?, 'artifact', 0, 'withdrawn')
       ON CONFLICT (digest) DO UPDATE SET state = 'withdrawn' WHERE state <> 'withdrawn'`,
      digest,
    ],
    ["DELETE FROM admissions WHERE digest = ?", digest],
  );
  remote.delete(blobKey(digest));
}

function isOneRecord(bytes: Uint8Array): boolean {
  try {
    return parseJsonl(bytes).length === 1;
  } catch (error) {
    if (error instanceof JsonlError) return false;
    throw error;
  }
}

/**
 * Drains the queue. Each blob is admitted at most once, however often its message arrives.
 * A message whose blob is absent or damaged is not acknowledged, so it ends as a dead letter.
 */
export function consume(remote: SimulatedRemote): void {
  for (;;) {
    const message = remote.receive();
    if (message === null) return;
    const { digest, id } = message;
    const [row] = remote.query(
      "SELECT state, kind, byte_length FROM blobs WHERE digest = ?",
      digest,
    );
    if (row === undefined) continue;
    if (row["state"] === "pending") {
      const bytes = remote.get(blobKey(digest));
      if (bytes === null || sha256(bytes) !== digest) continue;
      if (row["kind"] === "record" && !isOneRecord(bytes)) continue;
      remote.batch(
        [
          `INSERT INTO admissions (digest, message, at)
           SELECT digest, ?, ? FROM blobs WHERE digest = ? AND state = 'pending'`,
          id,
          remote.now(),
          digest,
        ],
        ["UPDATE blobs SET state = 'admitted' WHERE digest = ? AND state = 'pending'", digest],
      );
    }
    remote.acknowledge(id);
  }
}

/** Reads the remote through the same interface as a local copy. */
export function remoteBackup(remote: SimulatedRemote): Backup {
  return {
    latest: () => {
      const [row] = remote.query("SELECT digest, proof FROM checkpoints ORDER BY seq DESC LIMIT 1");
      if (row === undefined) return null;
      const bytes = remote.get(checkpointKey(row["digest"] as Sha256));
      if (bytes === null) throw new SyncError("damaged", "checkpoint body is missing");
      return { bytes, proof: row["proof"] as string };
    },
    lastSeq: () =>
      Number(remote.query("SELECT coalesce(max(seq), 0) AS seq FROM checkpoints")[0]?.["seq"]),
    isWithdrawn: (digest) =>
      remote.query("SELECT 1 FROM blobs WHERE digest = ? AND state = 'withdrawn'", digest).length >
      0,
    read: (digest) => remote.get(blobKey(digest)),
  };
}

/**
 * Publishes a checkpoint once everything it names is admitted. Keep the returned head
 * locally: without it, nobody can tell that a backup was rolled back.
 */
export function publish(
  source: Source,
  remote: SimulatedRemote,
  authenticator: Authenticator,
  options: PublishOptions,
): Head {
  const planned = plan(source);
  const admitted = new Set(
    remote.query("SELECT digest FROM blobs WHERE state = 'admitted'").map((row) => row["digest"]),
  );
  const waiting = planned.blobs.filter((b) => !admitted.has(b.digest)).map((b) => b.digest);
  if (waiting.length > 0) {
    throw new SyncError("not_admitted", `${waiting.length} blobs are not admitted`, waiting);
  }
  const next = nextCheckpoint(planned, remoteBackup(remote), options, remote.now(), authenticator);
  // It says that these are gone, including those that only an earlier checkpoint lists.
  const { withdrawn } = openCheckpoint(next.stored, authenticator).checkpoint;
  const present = withdrawn.filter((gone) => remote.get(blobKey(gone)) !== null);
  if (present.length > 0) {
    throw new SyncError("withdrawn", "push the withdrawal of these first", present);
  }
  if (!next.isNew) return next.head;
  const { seq, digest } = next.head;
  store(remote, checkpointKey(digest), digest, next.stored.bytes);
  remote.batch([
    "INSERT INTO checkpoints (seq, digest, proof) VALUES (?, ?, ?) ON CONFLICT (seq) DO NOTHING",
    seq,
    digest,
    next.stored.proof,
  ]);
  const [row] = remote.query("SELECT digest FROM checkpoints WHERE seq = ?", seq);
  if (row?.["digest"] !== digest) {
    throw new SyncError("checkpoint_conflict", "another writer published first");
  }
  return next.head;
}
