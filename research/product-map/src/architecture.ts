import { isSafeRelativePath, structuredDigest } from "../../../packages/contracts/src/index.ts";
import {
  type FactKind,
  type GraphStore,
  type Project,
  text,
} from "../../../packages/repo-graph/src/index.ts";

import { extractFacts } from "./extract.ts";

const configuration = new Set<FactKind>([
  "worker",
  "worker_binding",
  "worker_route",
  "worker_cron",
  "worker_env",
  "queue_consumer",
  "workflow",
  "workflow_trigger",
  "workflow_job",
  "deployment",
  "package",
  "package_script",
]);
const implementation = new Set<FactKind>([
  "route",
  "mount",
  "queue_send",
  "sql_table",
  "sol_contract",
  "sol_event",
  "sol_test",
]);

/** Scoped views of the authoritative repository graph. No execution or deployed-state inference. */
export function architecture(store: GraphStore, project: Project, revision: string) {
  store.assertProject(project);
  const report = store.report(project.namespace, revision);
  if (report === null) throw new Error("architecture revision unavailable");
  const selected = store.revisions(project.namespace).find((row) => row.revision === revision);
  if (selected === undefined) throw new Error("architecture revision unavailable");
  const current = store.files(project.namespace, revision);
  const items = current.flatMap((file) =>
    file.facts.flatMap((fact) => {
      if (!configuration.has(fact.kind) && !implementation.has(fact.kind)) return [];
      // Persist declaration roles. Resource values, IDs, strings from production settings and bodies stay outside this inventory.
      const environment = text(fact, "environment") || text(fact, "env") || null;
      const citation = store.cite(
        project,
        revision,
        { path: file.path, start: fact.start, end: fact.end },
        {
          policyVersion: "architecture-1",
          createdAt: selected.committedAt,
          producer: "product-map",
          evidenceClass: project.repository.startsWith("synthetic/") ? "synthetic" : "observed",
        },
      );
      const details =
        fact.kind === "worker_binding"
          ? text(fact, "bindingType")
          : fact.kind === "route"
            ? text(fact, "method")
            : fact.kind === "deployment"
              ? "registry-declaration"
              : "";
      return [
        {
          id: structuredDigest("architecture-evidence/1", [
            project.repositoryId,
            revision,
            file.path,
            fact.kind,
            fact.name,
            fact.start,
          ]),
          kind: fact.kind,
          name: fact.kind === "deployment" ? "contract registry" : fact.name,
          basis: configuration.has(fact.kind) ? ("configured" as const) : ("implemented" as const),
          environment,
          details,
          citation,
        },
      ];
    }),
  );
  const files = new Map(
    current.map((file) => [
      file.path,
      {
        path: file.path,
        blobSha: file.blob,
        bytes: Buffer.from(file.source),
      },
    ]),
  );
  const buildPaths = extractFacts({
    repository: project.repository,
    revision,
    committedAt: selected.committedAt,
    files,
  })
    .filter((fact) => fact.kind === "output_path" || fact.kind === "astro_adapter")
    .map((fact) => ({
      kind: fact.kind,
      value: fact.value,
      source: store.cite(
        project,
        revision,
        { path: fact.path, start: fact.line, end: fact.line },
        {
          policyVersion: "architecture-1",
          createdAt: selected.committedAt,
          producer: "product-map",
          evidenceClass: project.repository.startsWith("synthetic/") ? "synthetic" : "observed",
        },
      ),
    }));
  for (const file of current) {
    for (const fact of file.facts) {
      if (fact.kind !== "worker_binding" || text(fact, "bindingType") !== "assets") continue;
      const directory = text(fact, "resource").replace(/^\.\//u, "");
      if (!isSafeRelativePath(directory)) continue;
      buildPaths.push({
        kind: "output_path",
        value: directory,
        source: store.cite(
          project,
          revision,
          { path: file.path, start: fact.start, end: fact.end },
          {
            policyVersion: "architecture-1",
            createdAt: selected.committedAt,
            producer: "product-map",
            evidenceClass: project.repository.startsWith("synthetic/") ? "synthetic" : "observed",
          },
        ),
      });
    }
  }
  const workflows = new Set(
    items
      .filter((i) => i.kind === "workflow")
      .flatMap((i) => (i.citation.origin.kind === "git" ? [i.citation.origin.locator.path] : [])),
  );
  const documented = current
    .filter((file) => /(?:^|\/)README\.md$|^docs\//u.test(file.path))
    .flatMap((file) =>
      file.source.split("\n").flatMap((value, row) => {
        const paths = [
          ...new Set(value.match(/\.github\/workflows\/[a-zA-Z0-9_.-]+\.ya?ml/gu) ?? []),
        ];
        return paths
          .filter((path) => !workflows.has(path))
          .map((path) => ({
            path,
            state: {
              absent: "missing-from-pinned-tree",
              indexed: "declaration-unresolved",
              excluded: "excluded-from-index",
              unknown: "unknown-in-this-selection",
            }[store.pathStatus(project.namespace, revision, path)],
            origin: store.cite(
              project,
              revision,
              { path: file.path, start: row + 1, end: row + 1 },
              {
                policyVersion: "architecture-1",
                createdAt: selected.committedAt,
                producer: "product-map",
                evidenceClass: project.repository.startsWith("synthetic/")
                  ? "synthetic"
                  : "observed",
              },
            ),
          }));
      }),
    );
  const graph = store.graph(project.namespace, revision);
  const knownConnections = new Set([
    "mounts",
    "guards",
    "produces",
    "consumes",
    "reads",
    "writes",
    "indexes",
    "emits",
    "listens",
    "loads",
    "requests",
    "runs",
  ]);
  let unlocatedConnections = 0;
  const topology = graph.edges.flatMap((edge) => {
    if (!knownConnections.has(edge.kind)) return [];
    const from = graph.nodes.get(edge.from);
    const to = graph.nodes.get(edge.to);
    const location = (
      { path, start, end }: { path: string; start: number; end: number },
      fileLevel = false,
    ) => {
      const file = files.get(path);
      if (file === undefined || file.bytes.length === 0) return null;
      const lines = file.bytes.toString().split("\n").length - (file.bytes.at(-1) === 10 ? 1 : 0);
      if (start > lines) return null;
      return store.cite(
        project,
        revision,
        { path, start, end: fileLevel ? start : Math.min(end, lines) },
        {
          policyVersion: "architecture-1",
          createdAt: selected.committedAt,
          producer: "product-map",
          evidenceClass: project.repository.startsWith("synthetic/") ? "synthetic" : "observed",
        },
      );
    };
    const reference = location(edge);
    const fromCitation = from === undefined ? null : location(from, from.kind === "file");
    const toCitation = to === undefined ? null : location(to, to.kind === "file");
    if (reference === null || from === undefined || fromCitation === null) {
      unlocatedConnections += 1;
      return [];
    }
    const resolved = edge.resolution === "resolved" && toCitation !== null && to !== undefined;
    return [
      {
        kind: edge.kind,
        resolution: resolved
          ? ("resolved" as const)
          : edge.resolution === "external"
            ? ("external" as const)
            : ("unresolved" as const),
        from: { kind: from.kind, citation: fromCitation },
        to: resolved ? { kind: to.kind, citation: toCitation } : null,
        reference,
      },
    ];
  });
  const manifest = {
    version: 2,
    repositoryId: project.repositoryId,
    repository: project.repository,
    revision,
    production: "unknown" as const,
    registryVerification: "unverified" as const,
    coverage: report.coverage,
    selectionDigest: report.selectionDigest,
    topology,
    unlocatedConnections,
    items,
    buildPaths,
    documented,
  };
  return { ...manifest, digest: structuredDigest("architecture-view/2", manifest) };
}

export function compareArchitecture(
  before: ReturnType<typeof architecture>,
  after: ReturnType<typeof architecture>,
) {
  if (before.repositoryId !== after.repositoryId || before.repository !== after.repository) {
    throw new Error("architecture comparison requires one repository identity");
  }
  const key = (item: ReturnType<typeof architecture>["items"][number]) =>
    JSON.stringify([
      item.kind,
      item.name,
      item.environment,
      item.citation.origin.kind === "git" ? item.citation.origin.locator.path : "",
    ]);
  const older = new Map<string, string[]>();
  const newer = new Map<string, string[]>();
  for (const [view, target] of [
    [before, older],
    [after, newer],
  ] as const) {
    for (const item of view.items) {
      const id = key(item);
      target.set(id, [...(target.get(id) ?? []), item.citation.content.digest].sort());
    }
  }
  for (const [view, target] of [
    [before, older],
    [after, newer],
  ] as const) {
    for (const path of view.buildPaths) {
      const key = JSON.stringify([
        path.kind,
        path.source.origin.kind === "git" ? path.source.origin.locator.path : "",
      ]);
      target.set(key, [...(target.get(key) ?? []), path.value].sort());
    }
  }
  return [...new Set([...older.keys(), ...newer.keys()])]
    .sort()
    .filter((id) => JSON.stringify(older.get(id)) !== JSON.stringify(newer.get(id)));
}
