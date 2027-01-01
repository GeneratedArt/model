import type { DriveIndex, Hit } from "../../../packages/ingest-drive/src/index-store.ts";
import { sync } from "../../../packages/ingest-drive/src/sync.ts";
import { witnessLocation } from "../../../packages/ingest-drive/src/ancestry.ts";
import type { DriveProvider } from "../../../packages/ingest-drive/src/provider.ts";
import {
  bindChunk,
  readChunk,
  type ChunkGrant,
} from "../../../governance/revocation-replay/src/chunks.ts";
import {
  sameHead,
  type Authority,
  type GrantRef,
} from "../../../governance/revocation-replay/src/journal.ts";
import type { researchRights } from "./research-rights.ts";

export interface ResearchWorkspaceDependencies {
  readonly project: string;
  readonly rootId: string;
  readonly index: DriveIndex;
  readonly provider: DriveProvider;
  readonly authority: Authority;
  readonly access: ReturnType<typeof researchRights>;
  readonly now: () => string;
}

export interface ResearchHandle {
  readonly citation: ChunkGrant;
  readonly indexGrant: GrantRef;
  readonly storageGrant: GrantRef;
}

/** The live integration only returns hits and cached text through a current authority and tree. */
export function researchWorkspace(deps: ResearchWorkspaceDependencies) {
  const { project, rootId, provider, index, authority, access, now } = deps;
  let busy = false;
  const head = () => {
    const current = authority(now());
    if (current.head.project !== project) throw new Error("research_project_mismatch");
    return current.head;
  };
  head();
  const projectBinding = index.meta("researchProject");
  if (projectBinding !== null && projectBinding !== project)
    throw new Error("research_project_mismatch");
  const rootBinding = index.meta("root");
  if (rootBinding !== null && rootBinding !== rootId) throw new Error("research_project_mismatch");
  index.setMeta("researchProject", project);
  const refresh = async (full = false) => {
    const before = head();
    const receipt = await sync(index, provider, { rootId, rights: access.rights, now, full });
    if (!sameHead(before, head())) throw new Error("research_authority_changed");
    if (receipt.outcome === "interrupted") {
      const reason = receipt.reason;
      throw new Error(
        reason === "root_access_denied" ||
          reason === "feed_access_denied" ||
          reason === "root_not_found"
          ? reason
          : "research_refresh_unavailable",
      );
    }
    return receipt;
  };
  const serialized = async <T>(run: () => Promise<T>): Promise<T> => {
    if (busy) throw new Error("research_refresh_busy");
    busy = true;
    try {
      return await run();
    } finally {
      busy = false;
    }
  };
  const stillInTree = async (fileId: string, revision: string) => {
    const current = index.file(fileId);
    if (current?.presence !== "present" || current.revision !== revision) return false;
    try {
      await witnessLocation(provider, rootId, current);
      return true;
    } catch {
      return false;
    }
  };
  const deliver = (hit: Hit) => {
    const grant = access.lookup(hit.fileId, hit.revision, "cite");
    const indexGrant = access.lookup(hit.fileId, hit.revision, "index");
    const storageGrant = access.lookup(hit.fileId, hit.revision, "store");
    if (grant === null || indexGrant === null || storageGrant === null) return null;
    const citation = bindChunk(hit, grant, authority, now());
    return citation === null
      ? null
      : {
          handle: { citation, indexGrant, storageGrant },
          topic: access.topic(hit.fileId, hit.revision),
        };
  };
  const mayRead = (handle: ResearchHandle) => {
    const view = authority(now());
    const { citation, indexGrant, storageGrant } = handle;
    if (
      citation.project !== project ||
      citation.source.purpose !== "cite" ||
      indexGrant.purpose !== "index" ||
      storageGrant.purpose !== "store" ||
      [citation.source, indexGrant, storageGrant].some(
        (grant) =>
          grant.scope !== rootId ||
          grant.subject !== citation.source.subject ||
          grant.revision !== citation.source.revision ||
          view.permission(grant) !== "eligible",
      )
    )
      return false;
    return true;
  };
  const resolve = (handle: ResearchHandle) =>
    mayRead(handle) ? readChunk(index, handle.citation, access.rights, authority, now) : null;
  return {
    refresh: (full?: boolean) => serialized(() => refresh(full)),
    query: (query: string) =>
      serialized(async () => {
        if (query.trim() === "" || Buffer.byteLength(query) > 2048)
          throw new Error("invalid_research_query");
        const receipt = await refresh();
        const before = head();
        const candidates = index.search(query, {
          rights: access.rights,
          purpose: "cite",
          at: now(),
          limit: 10,
        });
        const located = new Map<string, boolean>();
        const hits = [];
        for (const hit of candidates) {
          let current = located.get(hit.fileId);
          if (current === undefined) {
            current = await stillInTree(hit.fileId, hit.revision);
            located.set(hit.fileId, current);
          }
          if (!current) continue;
          const item = deliver(hit);
          if (item !== null) hits.push(item);
        }
        if (!sameHead(before, head())) throw new Error("research_authority_changed");
        return {
          receipt,
          hits: hits.filter(({ handle }) => resolve(handle) !== null),
        };
      }),
    read: (token: ResearchHandle) =>
      serialized(async () => {
        const before = head();
        const { citation } = token;
        if (
          !mayRead(token) ||
          !(await stillInTree(citation.source.subject, citation.source.revision))
        )
          return null;
        if (!sameHead(before, head())) return null;
        return resolve(token);
      }),
  };
}
