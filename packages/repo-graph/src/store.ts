import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { openPrivateDatabase } from "@generatedart/evidence-store";
import {
  ContractError,
  sealRecord,
  sha256,
  sliceLines,
  structuredDigest,
  type SourceRef,
} from "@generatedart/contracts";
import { admit, extract, EXTRACTOR_VERSION, looksSecret } from "./extract.ts";
import type { Fact } from "./facts.ts";
import { pythonFacts } from "./extract-native.ts";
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
  readonly selectionDigest: string;
  readonly coverage: "complete" | "selected";
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  namespace TEXT PRIMARY KEY, repository_id INTEGER NOT NULL, repository TEXT NOT NULL,
  classification TEXT NOT NULL
) STRICT;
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

function gitBlobId(bytes: Buffer): string {
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

export class GraphStore {
  readonly #db: DatabaseSync;

  constructor(location: string) {
    this.#db = openPrivateDatabase(location);
    this.#db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.#db.exec(SCHEMA);
  }

  close(): void {
    this.#db.close();
  }

  assertProject(project: Project): void {
    const row = this.#db
      .prepare("SELECT * FROM projects WHERE namespace = ?")
      .get(project.namespace);
    if (
      row !== undefined &&
      (row["repository_id"] !== project.repositoryId ||
        row["repository"] !== project.repository ||
        row["classification"] !== project.classification)
    ) {
      throw new Error("repository identity does not match this index namespace");
    }
  }

  indexProject(project: Project, snapshot: Snapshot): IndexReport {
    if (
      !/^[a-z0-9][a-z0-9-]{0,62}$/u.test(project.namespace) ||
      !Number.isSafeInteger(project.repositoryId) ||
      project.repositoryId <= 0 ||
      !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/u.test(project.repository)
    ) {
      throw new Error("invalid repository identity");
    }
    this.assertProject(project);
    if (
      snapshot.identity !== undefined &&
      (snapshot.identity.repositoryId !== project.repositoryId ||
        snapshot.identity.repository !== project.repository)
    )
      throw new Error("mis-scoped repository snapshot");
    const previous = this.revisions(project.namespace);
    const binding = this.#db
      .prepare("SELECT 1 FROM projects WHERE namespace = ?")
      .get(project.namespace);
    if (binding === undefined && previous.length !== 0) {
      throw new Error("rebuild the legacy namespace with an explicit repository identity");
    }
    this.#db
      .prepare("INSERT OR IGNORE INTO projects VALUES (?, ?, ?, ?)")
      .run(project.namespace, project.repositoryId, project.repository, project.classification);
    return this.#index(project.namespace, snapshot);
  }

  index(namespace: string, snapshot: Snapshot): IndexReport {
    if (
      snapshot.identity !== undefined ||
      this.#db.prepare("SELECT 1 FROM projects WHERE namespace = ?").get(namespace) !== undefined
    ) {
      throw new Error("index this snapshot with an explicit repository identity");
    }
    return this.#index(namespace, snapshot);
  }

  #index(namespace: string, snapshot: Snapshot): IndexReport {
    if (
      !/^[a-z0-9][a-z0-9-]{0,62}$/u.test(namespace) ||
      !/^[a-f0-9]{40}$/u.test(snapshot.revision)
    ) {
      throw new Error("invalid index namespace or immutable revision");
    }
    const entries = [...snapshot.entries].sort((a, b) =>
      a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
    );
    if (
      entries.length > 150_000 ||
      entries.some(
        (entry, i) =>
          typeof entry.path !== "string" ||
          entries[i - 1]?.path === entry.path ||
          !/^[a-f0-9]{40}$/u.test(entry.blob) ||
          !Number.isSafeInteger(entry.size) ||
          entry.size < 0,
      )
    )
      throw new Error("invalid_snapshot_tree");
    const selectionDigest = structuredDigest("repository-selection/1", [
      snapshot.committedAt,
      snapshot.coverage ?? "selected",
      entries.map(({ path, blob, size }) => [path, blob, size]),
    ]);
    const known = this.report(namespace, snapshot.revision);
    if (known !== null) {
      if (known.selectionDigest !== selectionDigest) throw new Error("revision_selection_changed");
      return known;
    }

    const exclusions: { path: string; reason: string }[] = [];
    const admitted = entries.filter((entry) => {
      const decision = admit(entry.path, entry.size);
      if (!decision.admitted) exclusions.push({ path: entry.path, reason: decision.reason });
      return decision.admitted;
    });
    if (
      admitted.length > 30_000 ||
      admitted.reduce((n, entry) => n + entry.size, 0) > 64 * 1024 * 1024
    ) {
      throw new Error("repository snapshot exceeds the indexing budget");
    }
    const blobs = snapshot.read(admitted.map((e) => e.blob));
    const checkedBlobs = new Set<string>();
    const cached = this.#db.prepare(
      "SELECT facts FROM fact_cache WHERE extractor = ? AND path = ? AND blob = ?",
    );
    const remember = this.#db.prepare("INSERT OR REPLACE INTO fact_cache VALUES (?, ?, ?, ?)");
    const files: FileInput[] = [];
    let extracted = 0;
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const pending: { path: string; source: string; blob: string; cached: Row | undefined }[] = [];
      for (const entry of admitted) {
        const bytes = blobs.get(entry.blob);
        if (bytes === undefined || bytes.length !== entry.size)
          throw new Error("snapshot blob unavailable");
        if (!checkedBlobs.has(entry.blob)) {
          if (gitBlobId(bytes) !== entry.blob) throw new Error("snapshot_blob_integrity");
          checkedBlobs.add(entry.blob);
        }
        let source: string;
        try {
          source = decoder.decode(bytes);
        } catch {
          exclusions.push({ path: entry.path, reason: "not valid UTF-8" });
          continue;
        }
        if (source.includes("\0")) {
          exclusions.push({ path: entry.path, reason: "contains binary bytes" });
          continue;
        }
        if (looksSecret(source)) {
          exclusions.push({ path: entry.path, reason: "contains a credential-like value" });
          continue;
        }
        const row = cached.get(EXTRACTOR_VERSION, entry.path, entry.blob) as Row | undefined;
        pending.push({ path: entry.path, source, blob: entry.blob, cached: row });
      }
      const normalized = (source: string) =>
        source.replaceAll("\r\n", "\n").replace(/^\uFEFF/u, "");
      const python = pythonFacts(
        pending
          .filter((f) => f.cached === undefined && /\.pyi?$/u.test(f.path))
          .map((f) => ({ path: f.path, source: normalized(f.source) })),
      );
      let next = 0;
      for (const { path, blob, source, cached } of pending) {
        let facts: Fact[];
        if (cached === undefined) {
          facts = /\.pyi?$/u.test(path)
            ? (python[next++] ?? [])
            : extract(path, normalized(source));
          remember.run(EXTRACTOR_VERSION, path, blob, JSON.stringify(facts));
          extracted += 1;
        } else facts = JSON.parse(String(cached["facts"])) as Fact[];
        files.push({ path, blob, source, facts });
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
        selectionDigest,
        coverage: snapshot.coverage ?? "selected",
      };
      this.#delete(namespace, snapshot.revision);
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
    if (row["extractor"] !== EXTRACTOR_VERSION) return null;
    return JSON.parse(String(row["report"])) as IndexReport;
  }

  drop(namespace: string, revision: string): void {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#delete(namespace, revision);
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #delete(namespace: string, revision: string): void {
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

  identities(namespace: string, revision: string): { path: string; blob: string }[] {
    if (!this.#current(namespace, revision)) return [];
    return this.#db
      .prepare("SELECT path, blob FROM files WHERE namespace = ? AND revision = ? ORDER BY path")
      .all(namespace, revision)
      .map((row) => ({ path: String(row["path"]), blob: String(row["blob"]) }));
  }

  #current(namespace: string, revision: string): boolean {
    const row = this.#db
      .prepare("SELECT extractor FROM revisions WHERE namespace = ? AND revision = ?")
      .get(namespace, revision);
    return row?.["extractor"] === EXTRACTOR_VERSION;
  }

  file(namespace: string, revision: string, path: string): { source: string; blob: string } | null {
    if (!this.#current(namespace, revision)) return null;
    const row = this.#db
      .prepare("SELECT source, blob FROM files WHERE namespace = ? AND revision = ? AND path = ?")
      .get(namespace, revision, path);
    return row === undefined ? null : verifiedSource(row);
  }

  files(
    namespace: string,
    revision: string,
    allowed?: ReadonlySet<string>,
  ): { path: string; source: string; blob: string; facts: Fact[] }[] {
    if (!this.#current(namespace, revision)) return [];
    return this.#db
      .prepare(
        `SELECT f.path, f.source, f.blob, c.facts FROM files f
         JOIN fact_cache c ON c.path = f.path AND c.blob = f.blob AND c.extractor = ?
         WHERE f.namespace = ? AND f.revision = ?
           AND (? IS NULL OR f.path IN (SELECT value FROM json_each(?))) ORDER BY f.path`,
      )
      .all(
        EXTRACTOR_VERSION,
        namespace,
        revision,
        allowed === undefined ? null : 1,
        allowed === undefined ? "[]" : JSON.stringify([...allowed]),
      )
      .map((r) => ({
        ...verifiedSource(r),
        path: String(r["path"]),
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
    this.assertProject(project);
    const file = this.file(project.namespace, revision, at.path);
    if (file === null) {
      throw new ContractError("unresolved_reference", "file is not in the indexed revision");
    }
    const source = Buffer.from(file.source);
    const bytes = sliceLines(source, at.start, at.end);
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
    if (!this.#current(namespace, revision)) return [];
    return this.#db
      .prepare(
        "SELECT path, reason FROM exclusions WHERE namespace = ? AND revision = ? ORDER BY path",
      )
      .all(namespace, revision)
      .map((r) => ({ path: String(r["path"]), reason: String(r["reason"]) }));
  }

  /** Metadata only. An omitted or rejected blob cannot prove a path disappeared. */
  pathStatus(namespace: string, revision: string, path: string) {
    const report = this.report(namespace, revision);
    if (report === null) return "unknown";
    if (
      this.#db
        .prepare("SELECT 1 FROM files WHERE namespace = ? AND revision = ? AND path = ?")
        .get(namespace, revision, path) !== undefined
    )
      return "indexed";
    if (
      this.#db
        .prepare("SELECT 1 FROM exclusions WHERE namespace = ? AND revision = ? AND path = ?")
        .get(namespace, revision, path) !== undefined
    )
      return "excluded";
    return report.coverage === "complete" ? "absent" : "unknown";
  }

  graph(namespace: string, revision: string): Graph {
    if (!this.#current(namespace, revision)) return { namespace, nodes: new Map(), edges: [] };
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

function verifiedSource(row: Record<string, unknown>) {
  const source = String(row["source"]);
  const blob = String(row["blob"]);
  if (gitBlobId(Buffer.from(source)) !== blob)
    throw new ContractError("digest_mismatch", "indexed blob bytes do not match source identity");
  return { source, blob };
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
  if (source.endsWith("\n")) all.pop();
  const spans = facts
    .filter((f) =>
      /^(symbol|shader_interface|constant_value|route|sql_table|sol_function|sol_event|heading|workflow_job|queue_consumer)$/.test(
        f.kind,
      ),
    )
    .filter(
      (f) =>
        f.end - f.start >= 2 ||
        ["queue_consumer", "sol_event", "shader_interface", "constant_value"].includes(f.kind) ||
        (f.kind === "symbol" && typeof f.data["language"] === "string"),
    )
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
