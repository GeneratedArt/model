import { isAncestor } from "@generatedart/repo-graph";
import type { AskOptions } from "./ask.ts";

export interface Website {
  readonly repositoryId: number;
  readonly repository: string;
  /** The audited commit. The website's history contains it or leads up to it. */
  readonly baseline: string;
}
export const WEBSITE: Website = {
  repositoryId: 729939093,
  repository: "GeneratedArt/website",
  baseline: "363e142fb9f636478761e80d94e6dfe752e98159",
};

/** Something the person at the command line can correct. */
export class UsageError extends Error {}

function contains(repo: string, older: string, newer: string): boolean {
  try {
    return isAncestor(repo, older, newer);
  } catch {
    return false;
  }
}

/** Decides which project a commit belongs to, and refuses to call anything else the website. */
export function identify(
  repo: string,
  revision: string,
  named: { readonly repository?: string; readonly id?: string; readonly private?: boolean },
  website: Website = WEBSITE,
): { project: AskOptions["project"]; newer: boolean } {
  const later = contains(repo, website.baseline, revision);
  const isWebsite = later || contains(repo, revision, website.baseline);
  const id = Number(named.id);
  const own =
    named.repository !== undefined || named.id !== undefined
      ? { repositoryId: id, repository: (named.repository ?? "").replace(/\.git$/i, "") }
      : null;
  if (
    own !== null &&
    (!/^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.+$)[A-Za-z0-9._-]+$/.test(own.repository) ||
      !Number.isSafeInteger(id) ||
      id <= 0)
  ) {
    throw new UsageError("--repository is owner/name and --repository-id a positive number");
  }
  // A namespace has fewer characters to choose from than a repository name.
  const name = own?.repository.split("/")[1]?.toLowerCase() ?? "website";
  const short = name
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);
  if (short === "") throw new UsageError("--repository has no letter or digit in its name");
  // The name "website" is also the namespace of its evidence, so nothing else may use it.
  if (own === null || short === "website" || id === website.repositoryId) {
    if (!isWebsite) {
      throw new UsageError(
        "this is not GeneratedArt/website: give its own --repository and --repository-id",
      );
    }
    const { repositoryId, repository } = website;
    const classification = named.private === true ? "private" : "public";
    return {
      project: { namespace: "website", repositoryId, repository, classification },
      newer: later && revision !== website.baseline,
    };
  }
  return { project: { namespace: short, ...own, classification: "private" }, newer: false };
}
