export * from "./facts.ts";
export { changedPaths, isAncestor, openSnapshot, resolveRevision } from "./snapshot.ts";
export type { Snapshot, TreeEntry } from "./snapshot.ts";
export { admit, EXTRACTOR_VERSION, extract, looksSecret } from "./extract.ts";
export { link } from "./link.ts";
export { analyse } from "./analyse.ts";
export type { Finding, Locator } from "./analyse.ts";
export type {
  EdgeKind,
  FileInput,
  Graph,
  GraphEdge,
  GraphNode,
  NodeKind,
  Resolution,
} from "./link.ts";
export { GraphStore, graphDigest, impact, passages } from "./store.ts";
export type { IndexReport, Passage, Project } from "./store.ts";
export { importArchive, type ArchivePin } from "./archive.ts";
export { readGitHubArchive, type GitHubReadPort } from "./github.ts";
