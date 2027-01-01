import { DriveError, type DriveFile, type DriveProvider } from "./provider.ts";

/** Re-read real folders to the approved root. A shortcut or a cached parent establishes no scope. */
export async function witnessLocation(
  provider: Pick<DriveProvider, "getFile">,
  rootId: string,
  expected: Pick<DriveFile, "fileId" | "revision" | "parentId" | "kind">,
): Promise<{ file: DriveFile; ancestry: readonly string[] }> {
  const file = await provider.getFile(expected.fileId);
  if (
    file.fileId !== expected.fileId ||
    file.trashed ||
    file.kind === "shortcut" ||
    file.kind !== expected.kind ||
    file.revision !== expected.revision ||
    file.parentId !== expected.parentId
  )
    throw new DriveError("access_denied");

  const lineage: string[] = [];
  const seen = new Set([file.fileId]);
  let parent = file.parentId;
  for (let depth = 0; depth < 64 && parent !== null && !seen.has(parent); depth++) {
    const folder = await provider.getFile(parent);
    if (folder.fileId !== parent || folder.kind !== "folder" || folder.trashed) break;
    lineage.unshift(parent);
    if (parent === rootId) return { file, ancestry: lineage };
    seen.add(parent);
    parent = folder.parentId;
  }
  throw new DriveError("access_denied");
}
