import { admit } from "./extract.ts";
import { importArchive, type ArchivePin } from "./archive.ts";

/** An authenticated caller supplies the read-only GitHub connector. No ref lookup or checkout. */
export interface GitHubReadPort {
  repository(repository: string): Promise<{ id: number; repository: string }>;
  tree(pin: ArchivePin): Promise<{
    revision: string;
    committedAt: string;
    truncated: boolean;
    entries: readonly {
      path: string;
      blob: string;
      size: number;
      kind: "file" | "symlink" | "submodule";
    }[];
  }>;
  blob(pin: ArchivePin, blob: string): Promise<string>;
}

export async function readGitHubArchive(
  port: GitHubReadPort,
  pin: ArchivePin,
  permits: (path: string) => boolean,
) {
  if (
    !/^[a-f0-9]{40}$/u.test(pin.revision) ||
    !Number.isSafeInteger(pin.id) ||
    pin.id <= 0 ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(pin.repository)
  )
    throw new Error("invalid_repository_pin");
  const repository = await port.repository(pin.repository);
  if (repository.id !== pin.id || repository.repository !== pin.repository)
    throw new Error("repository_identity_changed");
  const tree = await port.tree(pin);
  if (tree.truncated || tree.revision !== pin.revision)
    throw new Error("incomplete_repository_tree");
  if (tree.entries.length > 200_000) throw new Error("repository_tree_budget");
  const selected = tree.entries.filter(
    (row) =>
      row.kind === "file" &&
      admit(row.path, row.size).admitted &&
      (permits(row.path) as unknown) === true,
  );
  if (
    selected.length > 4096 ||
    selected.reduce((bytes, row) => bytes + row.size, 0) > 32 * 1024 * 1024
  ) {
    throw new Error("repository_selection_budget");
  }
  const files = [];
  for (let offset = 0; offset < selected.length; offset += 8) {
    const group = await Promise.all(
      selected.slice(offset, offset + 8).map(async (row) => {
        if (!/^[a-f0-9]{40}$/u.test(row.blob)) throw new Error("invalid_blob_identity");
        return {
          path: row.path,
          blob: row.blob,
          size: row.size,
          source: await port.blob(pin, row.blob),
        };
      }),
    );
    files.push(...group);
  }
  const archive = { ...pin, at: tree.committedAt, files };
  // Validate exact UTF-8 bytes before returning an archive that can be staged.
  importArchive(archive, pin);
  return archive;
}
