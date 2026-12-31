#!/usr/bin/env node
/**
 * repo-graph index  --repo <mirror> --namespace <name> [--ref <ref>] --db <file>
 * repo-graph trace  --repo ... --from <text> [--depth n]
 * repo-graph findings | impact --base <ref>
 *
 * Reads a local Git object database. It never fetches and never checks anything out.
 */
import { parseArgs } from "node:util";
import { analyse } from "./analyse.ts";
import { isAncestor, openSnapshot, resolveRevision } from "./snapshot.ts";
import { GraphStore, impact } from "./store.ts";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    repo: { type: "string" },
    namespace: { type: "string" },
    repository: { type: "string" },
    "repository-id": { type: "string" },
    ref: { type: "string", default: "HEAD" },
    base: { type: "string" },
    db: { type: "string", default: ":memory:" },
    from: { type: "string" },
    depth: { type: "string", default: "3" },
  },
});

function required(name: "repo" | "namespace" | "base" | "from"): string {
  const value = values[name];
  if (value === undefined) {
    console.error(`--${name} is required`);
    process.exit(2);
  }
  return value;
}

const repo = required("repo");
const namespace = required("namespace");
const store = new GraphStore(values.db);
const revision = resolveRevision(repo, values.ref);
const name = values.repository;
const id = values["repository-id"];
if ((name === undefined) !== (id === undefined))
  throw new Error("give both repository identity options");
function index(at: string) {
  const snapshot = openSnapshot(repo, at);
  return name === undefined
    ? store.index(namespace, snapshot)
    : store.indexProject(
        {
          namespace,
          repository: name,
          repositoryId: Number(id),
          classification: "private",
        },
        snapshot,
      );
}
const report = index(revision);

switch (positionals[0]) {
  case "index": {
    console.log(JSON.stringify(report, null, 2));
    break;
  }
  case "findings":
    for (const f of analyse(
      store.graph(namespace, revision),
      store.files(namespace, revision),
      store.exclusions(namespace, revision),
    )) {
      console.log(`[${f.kind}, ${f.confidence}] ${f.statement}`);
      for (const e of f.evidence) console.log(`  ${e.path}:${e.start}-${e.end}  ${e.shows}`);
      for (const u of f.unresolved) console.log(`  unresolved: ${u}`);
    }
    break;
  case "trace": {
    const graph = store.graph(namespace, revision);
    const wanted = required("from").toLowerCase();
    let frontier = [...graph.nodes.values()]
      .filter((n) => n.name.toLowerCase().includes(wanted))
      .map((n) => n.id);
    const seen = new Set(frontier);
    for (let i = 0; i < Number(values.depth) && frontier.length > 0; i += 1) {
      const next: string[] = [];
      for (const e of graph.edges) {
        if (e.kind === "defines" || (!frontier.includes(e.from) && !frontier.includes(e.to)))
          continue;
        console.log(
          `${e.from} -${e.kind}-> ${e.to}  ${e.path}:${e.start}-${e.end} [${e.resolution}] ${e.note}`,
        );
        for (const id of [e.from, e.to]) {
          if (seen.has(id) || !graph.nodes.has(id)) continue;
          seen.add(id);
          next.push(id);
        }
      }
      frontier = next;
    }
    break;
  }
  case "impact": {
    const base = resolveRevision(repo, required("base"));
    index(base);
    const result = impact(store.graph(namespace, base), store.graph(namespace, revision));
    console.log(
      JSON.stringify(
        { base, revision, baseIsAncestor: isAncestor(repo, base, revision), ...result },
        null,
        2,
      ),
    );
    break;
  }
  default:
    console.error(
      "usage: repo-graph <index|findings|trace|impact> --repo <dir> --namespace <name>",
    );
    process.exitCode = 2;
}
store.close();
