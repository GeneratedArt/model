import type { Graph } from "../../../packages/repo-graph/src/index.ts";

/** Compare workflow declarations to an already selected documentation snapshot. */
export function workflowDrift(
  graph: Graph,
  documents: readonly { readonly path: string; readonly source: string }[],
  coverage: "complete" | "selected",
) {
  const paths = new Set(
    [...graph.nodes.values()].filter((node) => node.kind === "file").map((node) => node.path),
  );
  return documents
    .filter(({ path }) => path.endsWith(".md"))
    .flatMap(({ path, source }) =>
      source.split("\n").flatMap((line, index) =>
        [
          ...new Set(
            line.match(/(?:^|[^\w./-])(\.github\/workflows\/[a-zA-Z0-9._-]+\.ya?ml)(?![\w/])/gu) ??
              [],
          ),
        ]
          .map((value) => value.slice(value.indexOf(".github/")))
          .filter((target) => !paths.has(target))
          .map((target) => ({
            path,
            line: index + 1,
            target,
            outcome: coverage === "complete" ? ("missing" as const) : ("unverified" as const),
          })),
      ),
    );
}
