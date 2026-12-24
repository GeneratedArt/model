import { DatabaseSync } from "node:sqlite";
import { privateDatabase } from "@generatedart/research-inventory";
import {
  ContractError,
  sealRecord,
  sha256,
  sliceLines,
  type SourceRef,
} from "@generatedart/contracts";
import { admit, extract, EXTRACTOR_VERSION, looksSecret } from "./extract.ts";
import type { Fact } from "./facts.ts";
import { link, type FileInput, type Graph, type GraphEdge, type GraphNode } from "./link.ts";
import type { Snapshot } from "./snapshot.ts";

export interface Passage {
  readonly id: string;
  readonly path: string;
  readonly start: number;
  readonly end: number;
  readonly label: string;
  readonly text: string;
  readonly digest: string;
}

export interface Project {
  readonly namespace: string;
  readonly repositoryId: number;
  readonly repository: string;
  /** Copied to every citation. `public` only when anyone can read the repository. */
  readonly classification: SourceRef["classification"];
}

export interface IndexReport {
  readonly namespace: string;
  readonly revision: string;
  readonly files: number;
  readonly extracted: number;
  readonly reused: number;
  readonly nodes: number;
  readonly edges: number;
  readonly unresolved: number;
  readonly excluded: Readonly<Record<string, number>>;
  readonly graphDigest: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS fact_cache (
  extractor TEXT NOT NULL, path TEXT NOT NULL, blob TEXT NOT NULL, facts TEXT NOT NULL,
  PRIMARY KEY (extractor, path, blob)
) STRICT;
CREATE TABLE IF NOT EXISTS revisions (
  namespace TEXT NOT NULL, revision TEXT NOT NULL, committed_at TEXT NOT NULL,
  extractor TEXT NOT NULL, report TEXT NOT NULL,
  PRIMARY KEY (namespace, revision)
) STRICT;
CREATE TABLE IF NOT EXISTS files (
  namespace TEXT NOT NULL, revision TEXT NOT NULL, path TEXT NOT NULL, blob TEXT NOT NULL,
  source TEXT NOT NULL, PRIMARY KEY (namespace, revision, path)
) STRICT;
CREATE TABLE IF NOT EXISTS exclusions (
  namespace TEXT NOT NULL, revision TEXT NOT NULL, path TEXT NOT NULL, reason TEXT NOT NULL,
  PRIMARY KEY (namespace, revision, path)
) STRICT;
CREATE TABLE IF NOT EXISTS nodes (
  namespace TEXT NOT NULL, revision TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL,
  name TEXT NOT NULL, path TEXT NOT NULL, start INTEGER NOT NULL, "end" INTEGER NOT NULL,
  digest TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (namespace, revision, id)
) STRICT;
CREATE TABLE IF NOT EXISTS edges (
  namespace TEXT NOT NULL, revision TEXT NOT NULL, "from" TEXT NOT NULL, "to" TEXT NOT NULL,
  kind TEXT NOT NULL, path TEXT NOT NULL, start INTEGER NOT NULL, "end" INTEGER NOT NULL,
  resolution TEXT NOT NULL, note TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS edges_from ON edges(namespace, revision, "from");
CREATE INDEX IF NOT EXISTS edges_to ON edges(namespace, revision, "to");
`;

type Row = Record<string, string | number | null>;

export class GraphStore {
  readonly #db: DatabaseSync;

  constructor(location: string) {
    this.#db = new DatabaseSync(privateDatabase(location));
    this.#db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.#db.exec(SCHEMA);
  }

  close(): void {
    this.#db.close();
  }

  index(namespace: string, snapshot: Snapshot): IndexReport {
    const known = this.report(namespace, snapshot.revision);
    if (known !== null) return known;

    const exclusions: { path: string; reason: string }[] = [];
    const admitted = snapshot.entries.filter((entry) => {
      const decision = admit(entry.path, entry.size);
      if (!decision.admitted) exclusions.push({ path: entry.path, reason: decision.reason });
      return decision.admitted;
    });
    const blobs = snapshot.read(admitted.map((e) => e.blob));
    const cached = this.#db.prepare(
      "SELECT facts FROM fact_cache WHERE extractor = ? AND path = ? AND blob = ?",
    );
    const remember = this.#db.prepare("INSERT OR REPLACE INTO fact_cache VALUES (?, ?, ?, ?)");
    const files: FileInput[] = [];
    let extracted = 0;
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

    this.#db.exec("BEGIN IMMEDIATE");
    try {
      for (const entry of admitted) {
        let source: string;
        try {
          source = decoder.decode(blobs.get(entry.blob));
        } catch {
          exclusions.push({ path: entry.path, reason: "not valid UTF-8" });
          continue;
        }
        if (looksSecret(source)) {
          exclusions.push({ path: entry.path, reason: "contains a credential-like value" });
          continue;
        }
        const row = cached.get(EXTRACTOR_VERSION, entry.path, entry.blob) as Row | undefined;
        let facts: Fact[];
        if (row === undefined) {
          facts = extract(entry.path, source.replaceAll("\r\n", "\n"));
          remember.run(EXTRACTOR_VERSION, entry.path, entry.blob, JSON.stringify(facts));
          extracted += 1;
        } else facts = JSON.parse(String(row["facts"])) as Fact[];
        files.push({ path: entry.path, blob: entry.blob, source, facts });
      }
      const graph = link(namespace, files);
      const excluded: Record<string, number> = {};
      for (const { reason } of exclusions) excluded[reason] = (excluded[reason] ?? 0) + 1;
      const report: IndexReport = {
        namespace,
        revision: snapshot.revision,
        files: files.length,
        extracted,
        reused: files.length - extracted,
        nodes: graph.nodes.size,
        edges: graph.edges.length,
        unresolved: graph.edges.filter((e) => e.resolution === "unresolved").length,
        excluded,
        graphDigest: graphDigest(graph),
      };
      this.#write(namespace, snapshot, files, exclusions, graph, report);
      this.#db.exec("COMMIT");
      return report;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #write(
    namespace: string,
    snapshot: Snapshot,
    files: readonly FileInput[],
    exclusions: readonly { path: string; reason: string }[],
    graph: Graph,
    report: IndexReport,
  ): void {
    const rev = snapshot.revision;
    const file = this.#db.prepare("INSERT INTO files VALUES (?, ?, ?, ?, ?)");
    for (const f of files) file.run(namespace, rev, f.path, f.blob, f.source);
    const skip = this.#db.prepare("INSERT INTO exclusions VALUES (?, ?, ?, ?)");
    for (const e of exclusions) skip.run(namespace, rev, e.path, e.reason);
    const node = this.#db.prepare("INSERT INTO nodes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    for (const n of graph.nodes.values()) {
      node.run(
        namespace,
        rev,
        n.id,
        n.kind,
        n.name,
        n.path,
        n.start,
        n.end,
        n.digest,
        JSON.stringify(n.data),
      );
    }
    const edge = this.#db.prepare("INSERT INTO edges VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    for (const e of graph.edges) {
      edge.run(namespace, rev, e.from, e.to, e.kind, e.path, e.start, e.end, e.resolution, e.note);
    }
    this.#db
      .prepare("INSERT INTO revisions VALUES (?, ?, ?, ?, ?)")
      .run(namespace, rev, snapshot.committedAt, EXTRACTOR_VERSION, JSON.stringify(report));
  }

  report(namespace: string, revision: string): IndexReport | null {
    const row = this.#db
      .prepare("SELECT report, extractor FROM revisions WHERE namespace = ? AND revision = ?")
      .get(namespace, revision) as Row | undefined;
    if (row === undefined) return null;
    if (row["extractor"] !== EXTRACTOR_VERSION) {
      this.drop(namespace, revision);
      return null;
    }
    return JSON.parse(String(row["report"])) as IndexReport;
  }

  drop(namespace: string, revision: string): void {
    for (const table of ["files", "exclusions", "nodes", "edges", "revisions"]) {
      this.#db
        .prepare(`DELETE FROM ${table} WHERE namespace = ? AND revision = ?`)
        .run(namespace, revision);
    }
  }

  revisions(namespace: string): { revision: string; committedAt: string }[] {
    return this.#db
      .prepare(
        "SELECT revision, committed_at FROM revisions WHERE namespace = ? ORDER BY committed_at, revision",
      )
      .all(namespace)
      .map((r) => ({ revision: String(r["revision"]), committedAt: String(r["committed_at"]) }));
  }

  file(namespace: string, revision: string, path: string): { source: string; blob: string } | null {
    const row = this.#db
      .prepare("SELECT source, blob FROM files WHERE namespace = ? AND revision = ? AND path = ?")
      .get(namespace, revision, path);
    return row ? { source: String(row["source"]), blob: String(row["blob"]) } : null;
  }

  files(
    namespace: string,
    revision: string,
  ): { path: string; source: string; blob: string; facts: Fact[] }[] {
    return this.#db
      .prepare(
        `SELECT f.path, f.source, f.blob, c.facts FROM files f
         JOIN fact_cache c ON c.path = f.path AND c.blob = f.blob AND c.extractor = ?
         WHERE f.namespace = ? AND f.revision = ? ORDER BY f.path`,
      )
      .all(EXTRACTOR_VERSION, namespace, revision)
      .map((r) => ({
        path: String(r["path"]),
        source: String(r["source"]),
        blob: String(r["blob"]),
        facts: JSON.parse(String(r["facts"])) as Fact[],
      }));
  }

  /** A sealed citation for exact lines. Fails when the lines are not in this revision. */
  cite(
    project: Project,
    revision: string,
    at: { path: string; start: number; end: number },
    record: {
      policyVersion: string;
      createdAt: string;
      producer: string;
      evidenceClass: "synthetic" | "observed";
    },
  ): SourceRef {
    const file = this.file(project.namespace, revision, at.path);
    if (file === null) {
      throw new ContractError("unresolved_reference", "file is not in the indexed revision");
    }
    const bytes = sliceLines(Buffer.from(file.source), at.start, at.end);
    const identity = sha256(`${project.namespace}\n${revision}\n${at.path}\n${at.start}-${at.end}`);
    return sealRecord<"SourceRef">({
      schema: "SourceRef",
      schemaVersion: 1,
      id: `src_${identity.slice(7, 39)}`,
      project: project.namespace,
      classification: project.classification,
      policyVersion: record.policyVersion,
      createdAt: record.createdAt,
      provenance: {
        producer: record.producer,
        method: "deterministic",
        evidenceClass: record.evidenceClass,
        derivedFrom: [],
      },
      origin: {
        kind: "git",
        subject: { repositoryId: project.repositoryId, repository: project.repository, revision },
        locator: { path: at.path, blobSha: file.blob, startLine: at.start, endLine: at.end },
      },
      content: { digest: sha256(bytes), byteLength: bytes.byteLength, mediaType: "text/plain" },
    });
  }

  exclusions(namespace: string, revision: string): { path: string; reason: string }[] {
    return this.#db
      .prepare(
        "SELECT path, reason FROM exclusions WHERE namespace = ? AND revision = ? ORDER BY path",
      )
      .all(namespace, revision)
      .map((r) => ({ path: String(r["path"]), reason: String(r["reason"]) }));
  }

  graph(namespace: string, revision: string): Graph {
    const nodes = this.#db
      .prepare("SELECT * FROM nodes WHERE namespace = ? AND revision = ? ORDER BY id")
      .all(namespace, revision)
      .map((r) => toNode(r as Row));
    const edges = this.#db
      .prepare("SELECT * FROM edges WHERE namespace = ? AND revision = ? ORDER BY rowid")
      .all(namespace, revision)
      .map((r) => toEdge(r as Row));
    return { namespace, nodes: new Map(nodes.map((n) => [n.id, n])), edges };
  }
}

function toNode(r: Row): GraphNode {
  return {
    id: String(r["id"]),
    kind: String(r["kind"]) as GraphNode["kind"],
    name: String(r["name"]),
    path: String(r["path"]),
    start: Number(r["start"]),
    end: Number(r["end"]),
    digest: String(r["digest"]),
    data: JSON.parse(String(r["data"])) as GraphNode["data"],
  };
}

function toEdge(r: Row): GraphEdge {
  return {
    from: String(r["from"]),
    to: String(r["to"]),
    kind: String(r["kind"]) as GraphEdge["kind"],
    path: String(r["path"]),
    start: Number(r["start"]),
    end: Number(r["end"]),
    resolution: String(r["resolution"]) as GraphEdge["resolution"],
    note: String(r["note"]),
  };
}

export function graphDigest(graph: Graph): string {
  return sha256(JSON.stringify([graph.namespace, [...graph.nodes.values()], graph.edges]));
}

/** Nodes whose cited text changed between two revisions, plus everything that depends on them. */
export function impact(
  before: Graph,
  after: Graph,
  depth = 3,
): { changed: string[]; affected: string[] } {
  if (before.namespace !== after.namespace) throw new Error("impact never crosses namespaces");
  const changed = new Set<string>();
  for (const id of new Set([...before.nodes.keys(), ...after.nodes.keys()])) {
    if (before.nodes.get(id)?.digest !== after.nodes.get(id)?.digest) changed.add(id);
  }
  const dependents = new Map<string, Set<string>>();
  for (const e of [...before.edges, ...after.edges]) {
    if (e.kind === "defines") continue;
    // Producers and consumers of one queue or message depend on each other through it.
    const shared = /^(produces|consumes|emits|listens|assigns|writes|reads)$/.test(e.kind);
    add(dependents, e.to, e.from);
    if (shared) add(dependents, e.from, e.to);
  }
  const affected = new Set<string>();
  let frontier = [...changed];
  for (let i = 0; i < depth && frontier.length > 0; i += 1) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const d of dependents.get(id) ?? []) {
        if (changed.has(d) || affected.has(d)) continue;
        affected.add(d);
        next.push(d);
      }
    }
    frontier = next;
  }
  return { changed: [...changed].sort(), affected: [...affected].sort() };
}

function add(map: Map<string, Set<string>>, key: string, value: string): void {
  const set = map.get(key) ?? new Set<string>();
  set.add(value);
  map.set(key, set);
}

const MAX_LINES = 60;

/** Splits a file on symbol, route, table and heading boundaries, then fills the gaps. */
export function passages(path: string, source: string, facts: readonly Fact[]): Passage[] {
  const all = source.replaceAll("\r\n", "\n").split("\n");
  const spans = facts
    .filter((f) =>
      /^(symbol|route|sql_table|sol_function|sol_event|heading|workflow_job|queue_consumer)$/.test(
        f.kind,
      ),
    )
    .filter((f) => f.end - f.start >= 2 || f.kind === "queue_consumer" || f.kind === "sol_event")
    .map((f) => ({
      start: f.start,
      end: Math.min(f.end, all.length),
      label:
        f.kind === "route" && typeof f.data["method"] === "string"
          ? `${f.data["method"]} ${f.name}`
          : f.name,
    }))
    .sort((a, b) => a.start - b.start || b.end - a.end);
  const out: { start: number; end: number; label: string }[] = [];
  const cut = (start: number, end: number, label: string): void => {
    for (let s = start; s <= end; s += MAX_LINES - 8) {
      const e = Math.min(end, s + MAX_LINES - 1);
      if (all.slice(s - 1, e).some((l) => l.trim() !== "")) out.push({ start: s, end: e, label });
      if (e === end) break;
    }
  };
  let covered = 0;
  for (const s of spans) {
    if (s.start > covered + 1) cut(covered + 1, s.start - 1, "");
    // Nested spans stay, because a long router or contract is more useful in pieces.
    if (s.start > covered || s.end - s.start < MAX_LINES) cut(s.start, s.end, s.label);
    covered = Math.max(covered, s.end);
  }
  if (covered < all.length) cut(covered + 1, all.length, "");
  const seen = new Set<string>();
  return out.flatMap((p) => {
    const id = `${path}:${p.start}-${p.end}`;
    if (seen.has(id)) return [];
    seen.add(id);
    const body = all.slice(p.start - 1, p.end).join("\n");
    return [{ id, path, ...p, text: body, digest: sha256(body) }];
  });
}
