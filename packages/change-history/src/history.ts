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

function latestRows(rows: readonly Observation[], repositoryId: number) {
  const latest = new Map<number, Observation>();
  for (const raw of rows) {
    const row = clean(observation(raw, repositoryId));
    const previous = latest.get(row.number);
    if (
      previous?.at === row.at &&
      structuredDigest("history-row/1", previous) !== structuredDigest("history-row/1", row)
    )
      throw new Error("conflicting_history_observation");
    if (previous === undefined || previous.at < row.at) latest.set(row.number, row);
  }
  return [...latest.values()];
}

function additions(row: Observation): Map<string, string | null> {
  const paths = new Map<string, string | null>();
  for (const change of row.changes) {
    if (change.before === null && change.after !== null)
      paths.set(change.after, paths.has(change.after) ? null : change.path);
  }
  return paths;
}

function locate(row: Observation, change: Change, added: ReadonlyMap<string, string | null>) {
  return {
    repositoryId: row.repositoryId,
    number: row.number,
    at: row.at,
    base: row.base,
    head: row.head,
    revision: row.merged ?? row.head,
    beforeRevision: row.parents[0] ?? row.base,
    disposition: row.disposition,
    path: change.path,
    before: change.before,
    after: change.after,
    rename:
      change.after === null && change.before !== null ? (added.get(change.before) ?? null) : null,
  };
}

export type TimelineChange = ReturnType<typeof locate>;

export function timeline(
  rows: readonly Observation[],
  repositoryId: number,
  path: string,
  asOf?: string,
) {
  if (asOf !== undefined && !instant(asOf)) throw new Error("history_clock_unverified");
  if (!isSafeRelativePath(path)) throw new Error("history_path");
  return latestRows(asOf === undefined ? rows : rows.filter((row) => row.at <= asOf), repositoryId)
    .flatMap((row) =>
      row.changes
        .filter((change) => change.path === path)
        .map((change) => locate(row, change, additions(row))),
    )
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.number - b.number));
}

/** Match approved observations by exact issue/PR reference, changed path or path terms. */
export function historySearch(
  rows: readonly Observation[],
  repositoryId: number,
  query: string,
  permits: (change: TimelineChange) => boolean,
  asOf?: string,
) {
  if (rows.length > 10_000 || query.length > 512 || query.trim() === "")
    throw new Error("history_query_bounds");
  if (asOf !== undefined && !instant(asOf)) throw new Error("history_clock_unverified");
  const reference = /^(issue|pr|pull request)\s+#?(\d+)\??$/iu.exec(query.trim());
  const wanted = new Set(query.toLowerCase().match(/[a-z0-9_]+/gu));
  const result = [];
  let inspected = 0;
  for (const row of latestRows(
    rows.filter(
      (item) => item.repositoryId === repositoryId && (asOf === undefined || item.at <= asOf),
    ),
    repositoryId,
  )) {
    if (reference !== null) {
      const number = Number(reference[2]);
      if (
        reference[1]?.toLowerCase() === "issue"
          ? !row.issues.includes(number)
          : row.number !== number
      )
        continue;
    }
    const matches = [];
    const added = additions(row);
    for (const item of row.changes) {
      if (++inspected > 50_000) throw new Error("history_query_bounds");
      const change = locate(row, item, added);
      const path = `${change.path} ${change.rename ?? ""}`;
      const tokens = new Set(path.toLowerCase().match(/[a-z0-9_]+/gu));
      const score =
        reference !== null
          ? 1
          : path.includes(query.trim())
            ? 100
            : [...wanted].filter((word) => tokens.has(word)).length;
      if (score > 0 && permits(change)) matches.push({ change, score });
    }
    const best = matches.sort(
      (a, b) => b.score - a.score || a.change.path.localeCompare(b.change.path, "en"),
    )[0];
    if (best !== undefined)
      result.push({
        ...best,
        issues: row.issues,
        observationDigest: structuredDigest("history-row/1", row),
      });
  }
  return result
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.change.at.localeCompare(a.change.at, "en") ||
        a.change.number - b.change.number,
    )
    .slice(0, 10)
    .map(({ score: _score, ...hit }) => hit);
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
