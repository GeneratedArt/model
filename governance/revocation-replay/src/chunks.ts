import { sha256 } from "../../../packages/contracts/src/index.ts";
import type { DriveIndex, Hit } from "../../../packages/ingest-drive/src/index-store.ts";
import type { RightsPort } from "../../../packages/ingest-drive/src/rights.ts";
import { sameHead, type Authority, type GrantRef } from "./journal.ts";

export interface ChunkGrant {
  readonly version: number;
  readonly project: string;
  readonly handle: string;
  readonly source: GrantRef;
  readonly contentDigest: string;
}

/** The handle and all provenance stay private. It carries no document bytes. */
export function bindChunk(
  hit: Hit,
  source: GrantRef,
  current: Authority,
  at: string,
): ChunkGrant | null {
  const view = current(at);
  if (
    source.subject !== hit.fileId ||
    source.revision !== hit.revision ||
    view.permission(source) !== "eligible"
  )
    return null;
  return {
    version: 1,
    project: view.head.project,
    handle: hit.handle,
    source: { ...source },
    contentDigest: sha256(hit.text),
  };
}

export function readChunk(
  index: DriveIndex,
  token: ChunkGrant,
  rights: RightsPort,
  current: Authority,
  now: () => string,
): string | null {
  const before = current(now());
  if (
    token.version !== 1 ||
    token.project !== before.head.project ||
    before.permission(token.source) !== "eligible"
  )
    return null;
  const text = index.read(token.handle, {
    rights,
    purpose: token.source.purpose,
    at: before.at,
    binding: { fileId: token.source.subject, revision: token.source.revision },
  });
  const after = current(now());
  return text !== null &&
    sha256(text) === token.contentDigest &&
    sameHead(before.head, after.head) &&
    after.permission(token.source) === "eligible"
    ? text
    : null;
}
