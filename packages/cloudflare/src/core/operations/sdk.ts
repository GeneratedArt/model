import type { Selection } from "./selection.ts";

export interface SdkCoverage {
  readonly covered: readonly string[];
  /** The SDK has no method for these. That says nothing about the provider. */
  readonly absent: readonly string[];
  /** Calls whose address is not written as text. They could be anything. */
  readonly unread: number;
}

const CALL =
  /_client\.(getAPIList|get|post|put|patch|delete)\(\s*(?:path)?(?:`([^`]*)`|"([^"]*)"|'([^']*)')?([^;]*)/g;
/** A list can use another verb, and says so in its options. */
const OTHER = /\bmethod: ["'](get|post|put|patch|delete)["']/;

/** Only the shape of a path counts, because the SDK names its parameters differently. */
const shape = (path: string) => path.replace(/\$?\{[^}]*\}/g, "{}").replace(/\?.*$/, "");

/** Which selected operations the source text of the official SDK has a method for. Runs nothing. */
export function compareSdk(
  sources: readonly string[],
  selections: readonly Pick<Selection, "id" | "method" | "path">[],
): SdkCoverage {
  const known = new Set<string>();
  let unread = 0;
  for (const source of sources) {
    for (const [, verb = "", a, b, c, rest = ""] of source.matchAll(CALL)) {
      const path = a ?? b ?? c;
      if (path === undefined) {
        unread += 1;
        continue;
      }
      const listed = OTHER.exec(rest)?.[1] ?? "get";
      const method = (verb === "getAPIList" ? listed : verb).toUpperCase();
      const found = shape(path);
      // One method can serve accounts and zones.
      for (const scope of found.startsWith("/{}/{}") ? ["/accounts", "/zones"] : [null]) {
        known.add(`${method} ${scope === null ? found : scope + found.slice(3)}`);
      }
    }
  }
  const has = ({ method, path }: Pick<Selection, "method" | "path">) =>
    known.has(`${method} ${shape(path)}`);
  const ids = (some: readonly { readonly id: string }[]) => some.map(({ id }) => id).toSorted();
  return {
    covered: ids(selections.filter(has)),
    absent: ids(selections.filter((one) => !has(one))),
    unread,
  };
}
