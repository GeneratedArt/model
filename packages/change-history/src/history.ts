import {
  isPlainObject,
  isSafeRelativePath,
  structuredDigest,
} from "../../../packages/contracts/src/index.ts";
import { impact, type Graph } from "../../../packages/repo-graph/src/index.ts";

export type Disposition = "open" | "merged" | "closed-unresolved" | "rejected" | "abandoned";
export interface Change {
  readonly path: string;
  readonly before: string | null;
  readonly after: string | null;
}
export interface Observation {
  readonly repositoryId: number;
  readonly number: number;
  readonly base: string;
  readonly head: string;
  readonly merged: string | null;
  readonly parents: readonly string[];
  readonly disposition: Disposition;
  readonly at: string;
  readonly changes: readonly Change[];
  readonly issues: readonly number[];
  readonly attempts: readonly {
    readonly run: number;
    readonly attempt: number;
    readonly head: string;
    readonly outcome: "pass" | "fail" | "unknown";
  }[];
  readonly reviewRef: string | null;
}
export interface Page {
  readonly cursor: string | null;
  readonly next: string | null;
  readonly rows: readonly unknown[];
}
const sha = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{40}$/u.test(v);
const pos = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const token = (v: unknown): v is string =>
  typeof v === "string" && /^[a-zA-Z0-9._:-]{1,128}$/u.test(v);
const object = (value: unknown, keys: string): value is Record<string, unknown> =>
  isPlainObject(value) && Object.keys(value).sort().join(" ") === keys;
const instant = (v: unknown): v is string =>
  typeof v === "string" && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;

export function observation(raw: unknown, repositoryId: number): Observation {
  if (
    !object(
      raw,
      "at attempts base changes disposition head issues merged number parents repositoryId reviewRef",
    ) ||
    raw["repositoryId"] !== repositoryId ||
    !pos(raw["number"]) ||
    !sha(raw["base"]) ||
    !sha(raw["head"]) ||
    !instant(raw["at"]) ||
    !["open", "merged", "closed-unresolved", "rejected", "abandoned"].includes(
      String(raw["disposition"]),
    ) ||
    !Array.isArray(raw["parents"]) ||
    raw["parents"].length > 16 ||
    !raw["parents"].every(sha) ||
    !Array.isArray(raw["changes"]) ||
    raw["changes"].length > 5000 ||
    !Array.isArray(raw["issues"]) ||
    raw["issues"].length > 256 ||
    !raw["issues"].every(pos) ||
    !Array.isArray(raw["attempts"]) ||
    raw["attempts"].length > 256 ||
    (raw["reviewRef"] !== null && !token(raw["reviewRef"]))
  )
    throw new Error("history_observation_refused");
  if (raw["disposition"] === "merged") {
    if (!sha(raw["merged"]) || raw["parents"].length === 0) throw new Error("unverified_merge");
  } else if (raw["merged"] !== null || raw["parents"].length > 0)
    throw new Error("unverified_merge");
  if (["rejected", "abandoned"].includes(String(raw["disposition"])) && raw["reviewRef"] === null) {
    throw new Error("unverified_disposition");
  }
  const paths = new Set<string>();
  for (const c of raw["changes"] as unknown[]) {
    if (
      !object(c, "after before path") ||
      typeof c["path"] !== "string" ||
      !isSafeRelativePath(c["path"]) ||
      paths.has(c["path"]) ||
      (c["after"] !== null && !sha(c["after"])) ||
      (c["before"] !== null && !sha(c["before"])) ||
      c["before"] === c["after"]
    )
      throw new Error("history_change_refused");
    paths.add(c["path"]);
  }
  const seen = new Set<string>();
  for (const a of raw["attempts"] as unknown[]) {
    if (
      !object(a, "attempt head outcome run") ||
      !pos(a["run"]) ||
      !pos(a["attempt"]) ||
      a["head"] !== raw["head"] ||
      !["pass", "fail", "unknown"].includes(String(a["outcome"]))
    ) {
      throw new Error("history_attempt_refused");
    }
    const key = `${a["run"]}/${a["attempt"]}`;
    if (seen.has(key)) throw new Error("history_attempt_refused");
    seen.add(key);
  }
  return raw as unknown as Observation;
}

function clean(item: Observation): Observation {
  return {
    ...item,
    changes: [...item.changes].sort((a, b) => (a.path < b.path ? -1 : 1)),
    issues: [...new Set(item.issues)].sort((a, b) => a - b),
    attempts: [...item.attempts].sort((a, b) => a.run - b.run || a.attempt - b.attempt),
  };
}

/** A complete sequence admits atomically. Partial responses never advance the observation set. */
export function importHistory(
  repositoryId: number,
  previous: readonly Observation[],
  pages: readonly Page[],
) {
  if (!pos(repositoryId) || pages.length === 0 || pages.length > 1024)
    throw new Error("history_scope");
  const out = new Map<string, Observation>();
  const add = (value: unknown) => {
    const incoming = clean(observation(value, repositoryId));
    const key = `${incoming.number}/${incoming.at}`;
    const old = out.get(key);
    if (
      old !== undefined &&
      structuredDigest("history-row/1", old) !== structuredDigest("history-row/1", incoming)
    ) {
      throw new Error("conflicting_history_observation");
    }
    out.set(key, incoming);
  };
  previous.forEach(add);
  const cursors = new Set<string | null>();
  let want: string | null = null;
  for (const [index, page] of pages.entries()) {
    if (
      page.cursor !== want ||
      cursors.has(page.cursor) ||
      (page.next !== null && !token(page.next)) ||
      page.rows.length > 1024 ||
      (page.next === null) !== (index === pages.length - 1)
    )
      throw new Error("partial_history");
    cursors.add(page.cursor);
    page.rows.forEach(add);
    want = page.next;
  }
  const rows = [...out.values()].sort((a, b) =>
    a.at < b.at ? -1 : a.at > b.at ? 1 : a.number - b.number,
  );
  return { repositoryId, rows, digest: structuredDigest("change-history/1", [repositoryId, rows]) };
}

export function timeline(rows: readonly Observation[], repositoryId: number, path: string) {
  if (!isSafeRelativePath(path)) throw new Error("history_path");
  const latest = new Map<number, Observation>();
  for (const raw of rows) {
    const row = observation(raw, repositoryId);
    const previous = latest.get(row.number);
    if (previous === undefined || previous.at < row.at) latest.set(row.number, row);
  }
  return [...latest.values()]
    .flatMap((row) => {
      const change = row.changes.find((item) => item.path === path);
      if (change === undefined) return [];
      const moves =
        change.after === null
          ? row.changes.filter((c) => c.before === null && c.after === change.before)
          : [];
      return [
        {
          repositoryId,
          number: row.number,
          at: row.at,
          base: row.base,
          head: row.head,
          revision: row.merged ?? row.head,
          beforeRevision: row.parents[0] ?? row.base,
          disposition: row.disposition,
          path,
          before: change.before,
          after: change.after,
          rename: moves.length === 1 ? (moves[0]?.path ?? null) : null,
        },
      ];
    })
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.number - b.number));
}

export interface RevisionGraph {
  readonly repositoryId: number;
  readonly revision: string;
  readonly graph: Graph;
}

export function symbolTimeline(row: Observation, base: RevisionGraph, next: RevisionGraph) {
  observation(row, base.repositoryId);
  if (
    next.repositoryId !== base.repositoryId ||
    base.revision !== (row.parents[0] ?? row.base) ||
    next.revision !== (row.merged ?? row.head)
  )
    throw new Error("mis-scoped change graph");
  return impact(base.graph, next.graph);
}
