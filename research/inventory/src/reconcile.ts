import { sha256, structuredDigest } from "@generatedart/contracts";
import {
  FACETS,
  type Attestation,
  type Changes,
  type CountCheck,
  type Disposition,
  type Facet,
  type FacetState,
  type Inventory,
  type InventoryInput,
  type InventoryRecord,
  type ObservedFile,
  type RangeInput,
  type SeriesCheck,
  type SeriesInput,
  type Unresolved,
} from "./types.ts";

const UNKNOWN = Object.fromEntries(FACETS.map((f) => [f, "unknown"])) as Record<Facet, FacetState>;

const recordId = (...parts: string[]): string =>
  `inv_${sha256(parts.join("\n")).slice("sha256:".length, 39)}`;

/** Identity of a file is its provider ID, so a rename or a move keeps the record. */
export const fileRecordId = (fileId: string): string => recordId("file", fileId);

export const normaliseTitle = (title: string): string =>
  title.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();

export function parseColumnRange(range: string): { column: string; first: number; last: number } {
  const m = /^([A-Z]{1,3})([1-9]\d{0,6}):([A-Z]{1,3})([1-9]\d{0,6})$/.exec(range);
  const [, column = "", first = "", end = "", last = ""] = m ?? [];
  if (m === null || column !== end || Number(last) < Number(first)) {
    throw new Error("range must cover one column from top to bottom");
  }
  return { column, first: Number(first), last: Number(last) };
}

/**
 * Reconcile one observation with the previous inventory. The previous inventory is never
 * shortened: a record that disappears keeps its row and says why. Input is data, so nothing in
 * a title or cell can change a rule.
 */
export function reconcile(
  previous: Inventory | null,
  input: InventoryInput,
): { inventory: Inventory; changes: Changes } {
  if (previous !== null && input.listing.observedAt < previous.observedAt) {
    throw new Error("observation is older than the inventory");
  }
  const unresolved: Unresolved[] = [];
  input = deduplicateListing(input, unresolved);
  const { listing } = input;
  input = {
    ...input,
    ranges: input.ranges.map((range): RangeInput => {
      const { read } = range;
      if (read.state !== "read") return range;
      const file = listing.files.find((candidate) => candidate.fileId === read.fileId);
      const denied = listing.inaccessible.some(
        ({ fileId }) => fileId === read.fileId || file?.ancestry.includes(fileId),
      );
      if (
        !denied &&
        file?.kind === "spreadsheet" &&
        file.ancestry[0] === listing.rootId &&
        file.revision === read.revision
      )
        return range;
      unresolved.push({
        code: "sheet_scope_unverified",
        subject: range.name,
        detail: denied ? "access_denied" : "listing_revision_or_ancestry_mismatch",
      });
      return { ...range, read: { state: denied ? "access_denied" : "interrupted" } };
    }),
  };
  const before = new Map((previous?.records ?? []).map((r) => [r.id, r]));
  const records = new Map<string, InventoryRecord>();

  for (const r of fileRecords(input, before, unresolved)) records.set(r.id, r);
  for (const range of input.ranges) {
    for (const r of rowRecords(range, input, before, records)) records.set(r.id, r);
  }
  // Anything not seen this time stays, with its last known content.
  for (const [id, old] of before) {
    if (!records.has(id)) records.set(id, unseen(old, input));
  }

  const attested = attest([...records.values()], input.attestations, unresolved);
  const counts = [...fileCounts(input), ...input.ranges.map(rangeCount)];
  const series = input.series.sources.map((s) => checkSeries(s, input.series));
  compareSeries(input, unresolved);
  if (input.register.state !== "read") {
    unresolved.push({
      code: "PENDING_REGISTER_LOOKUP",
      subject: "register",
      detail: input.register.state,
    });
  }
  const inventory: Inventory = {
    schema: "inventory/1",
    observedAt: input.listing.observedAt,
    register: input.register.state === "read" ? "LOCATED" : "PENDING_REGISTER_LOOKUP",
    ...(input.register.state === "read"
      ? { registerSource: { fileId: input.register.fileId, revision: input.register.revision } }
      : {}),
    records: attested.sort((a, b) => (a.id < b.id ? -1 : 1)),
    counts,
    series,
    unresolved: unresolved.sort((a, b) =>
      a.code + a.subject + a.detail < b.code + b.subject + b.detail ? -1 : 1,
    ),
  };
  return { inventory, changes: diff(before, inventory.records) };
}

/** Pagination retries may repeat an observation. Conflicting repeats do not establish completeness. */
function deduplicateListing(input: InventoryInput, unresolved: Unresolved[]): InventoryInput {
  const unique = new Map<string, ObservedFile>();
  const conflicted = new Set<string>();
  for (const file of input.listing.files) {
    const old = unique.get(file.fileId);
    if (old === undefined) unique.set(file.fileId, file);
    else if (
      structuredDigest("inventory-listing-file/1", old) !==
      structuredDigest("inventory-listing-file/1", file)
    ) {
      conflicted.add(file.fileId);
    }
  }
  for (const subject of conflicted) {
    unresolved.push({
      code: "inconsistent_page_observations",
      subject,
      detail: "file repeated with different metadata",
    });
    unique.delete(subject);
  }
  return {
    ...input,
    listing: {
      ...input.listing,
      complete: input.listing.complete && conflicted.size === 0,
      files: [...unique.values()],
      inaccessible: [
        ...input.listing.inaccessible,
        ...[...conflicted].map((fileId) => ({ fileId, reason: "interrupted" as const })),
      ],
    },
  };
}

function fileRecords(
  input: InventoryInput,
  before: ReadonlyMap<string, InventoryRecord>,
  unresolved: Unresolved[],
): InventoryRecord[] {
  const { listing, register } = input;
  const files = new Map<string, ObservedFile>();
  for (const f of listing.files) if (f.kind !== "folder") files.set(f.fileId, f);

  const names = new Map<string, string[]>();
  const superseded = new Map<string, string>();
  const conflicted = new Set<string>();
  if (register.state === "read") {
    const owners = new Map<string, Set<string>>();
    for (const e of register.entries) {
      if (e.fileId === null || !files.has(e.fileId)) {
        unresolved.push({
          code: "historical_id_without_file",
          subject: e.historicalId,
          detail: e.fileId === null ? "register names no file" : "file is not in the listing",
        });
      }
      if (e.fileId === null) continue;
      const held = owners.get(e.historicalId) ?? new Set<string>();
      owners.set(e.historicalId, held.add(e.fileId));
      names.set(e.fileId, [...(names.get(e.fileId) ?? []), e.historicalId]);
      if (e.supersededBy !== null) superseded.set(e.fileId, e.supersededBy);
    }
    for (const [id, held] of owners) {
      if (held.size > 1) {
        conflicted.add(id);
        unresolved.push({
          code: "historical_id_conflict",
          subject: id,
          detail: `${held.size} files claim it`,
        });
      }
    }
  }

  // The oldest file with given bytes keeps its place. Later ones point at it.
  const denied = new Map(listing.inaccessible.map((x) => [x.fileId, x.reason]));
  const canonical = new Map<string, string>();
  const titles = new Map<string, number>();
  const ordered = [...files.values()].sort((a, b) =>
    a.modifiedAt + a.fileId < b.modifiedAt + b.fileId ? -1 : 1,
  );
  for (const f of ordered) {
    if (
      f.ancestry[0] === listing.rootId &&
      !denied.has(f.fileId) &&
      !f.ancestry.some((id) => denied.has(id)) &&
      f.kind !== "other" &&
      f.digest !== null &&
      !canonical.has(f.digest)
    )
      canonical.set(f.digest, f.fileId);
    const t = normaliseTitle(f.title);
    titles.set(t, (titles.get(t) ?? 0) + 1);
  }
  for (const [title, n] of titles) {
    if (n > 1) unresolved.push({ code: "shared_title", subject: title, detail: `${n} files` });
  }

  return ordered.map((f) => {
    const id = fileRecordId(f.fileId);
    const old = before.get(id);
    const first = f.digest === null ? undefined : canonical.get(f.digest);
    const historicalIds = [...new Set(names.get(f.fileId) ?? [])].sort();
    const blocked = denied.get(f.fileId) ?? f.ancestry.map((id) => denied.get(id)).find(Boolean);
    const [disposition, reason, related] = ((): [Disposition, string, string | null] => {
      if (f.ancestry[0] !== listing.rootId) return ["excluded", "outside_approved_tree", null];
      if (f.kind === "other") return ["excluded", "unsupported_kind", null];
      if (blocked !== undefined) return ["pending", blocked, null];
      const next = superseded.get(f.fileId);
      if (next !== undefined) return ["superseded", "register_supersedes", fileRecordId(next)];
      if (first !== undefined && first !== f.fileId) {
        return ["duplicate", "identical_content", fileRecordId(first)];
      }
      if (register.state !== "read") return ["pending", "register_unavailable", null];
      if (historicalIds.length === 0) return ["pending", "not_in_register", null];
      if (historicalIds.every((mapped) => conflicted.has(mapped))) {
        return ["pending", "only_disputed_register_mappings", null];
      }
      return ["accepted", "listed_in_register", null];
    })();
    return {
      id,
      kind: "file",
      title: f.title,
      provenance: {
        fileId: f.fileId,
        revision: f.revision,
        tab: null,
        cell: null,
        ancestry: f.ancestry,
        modifiedAt: f.modifiedAt,
        observedAt: input.listing.observedAt,
      },
      version: structuredDigest("inventory-version/1", [f.fileId, f.revision, f.digest]),
      disposition,
      reason,
      related,
      historicalIds,
      formerTitles: former(old, f.title),
      access: blocked === undefined ? "readable" : "unreadable",
      states: { discovered: "yes", ...UNKNOWN },
    };
  });
}

/** Rows are identified by their text and occurrence, so inserting a row above keeps every ID. */
function rowRecords(
  range: RangeInput,
  input: InventoryInput,
  before: ReadonlyMap<string, InventoryRecord>,
  files: ReadonlyMap<string, InventoryRecord>,
): InventoryRecord[] {
  const { column, first, last } = parseColumnRange(range.range);
  const { read } = range;
  if (read.state !== "read") return [];
  if (read.cells.length !== last - first + 1) {
    throw new Error("a read range must report every row, blanks included");
  }
  const file = input.listing.files.find((f) => f.fileId === read.fileId);
  const sheet = files.get(fileRecordId(read.fileId));
  const [listed, why]: [Disposition, string] =
    sheet?.disposition === "accepted"
      ? ["accepted", "distinct_row_of_listed_sheet"]
      : ["pending", sheet === undefined ? "sheet_not_listed" : `sheet_${sheet.reason}`];
  const seen = new Map<string, number>();
  return read.cells.map((cell, i) => {
    const at = `${column}${first + i}`;
    const title = cell ?? "";
    const text = normaliseTitle(title);
    const n = (seen.get(text) ?? 0) + 1;
    seen.set(text, n);
    const key = (occurrence: number): string =>
      recordId("row", read.fileId, range.tab, range.name, text, String(occurrence));
    const blank = text === "";
    // A blank has nothing but its place.
    const id = blank ? recordId("blank", read.fileId, range.tab, range.name, at) : key(n);
    return {
      id,
      kind: "row",
      title,
      provenance: {
        fileId: read.fileId,
        revision: read.revision,
        tab: range.tab,
        cell: at,
        ancestry: file?.ancestry ?? [],
        modifiedAt: file?.modifiedAt ?? null,
        observedAt: input.listing.observedAt,
      },
      version: structuredDigest("inventory-version/1", [
        read.fileId,
        read.revision,
        range.tab,
        title,
      ]),
      disposition: blank ? "excluded" : n > 1 ? "duplicate" : listed,
      reason: blank ? "blank_cell" : n > 1 ? "repeated_name" : why,
      related: !blank && n > 1 ? key(1) : null,
      historicalIds: before.get(id)?.historicalIds ?? [],
      formerTitles: former(before.get(id), title),
      access: "readable",
      states: { discovered: "yes", ...UNKNOWN },
    };
  });
}

function former(old: InventoryRecord | undefined, title: string): readonly string[] {
  if (old === undefined) return [];
  return old.title === title
    ? old.formerTitles
    : [...new Set([...old.formerTitles, old.title])].filter((t) => t !== title);
}

function unseen(old: InventoryRecord, input: InventoryInput): InventoryRecord {
  const { listing } = input;
  if (old.kind === "row") {
    const cell = old.provenance.cell ?? "";
    const row = Number(cell.match(/\d+$/u)?.[0]);
    const reread = input.ranges.some((range) => {
      if (
        range.read.state !== "read" ||
        range.read.fileId !== old.provenance.fileId ||
        range.tab !== old.provenance.tab
      )
        return false;
      const { column, first, last } = parseColumnRange(range.range);
      return column === cell.replace(/\d+$/u, "") && row >= first && row <= last;
    });
    // An unread sheet says nothing about its rows.
    return reread
      ? { ...old, disposition: "superseded", reason: "absent_in_newer_revision", access: "gone" }
      : { ...old, access: "unreadable" };
  }
  const denied = listing.inaccessible.some((x) => x.fileId === old.provenance.fileId);
  if (denied || !listing.complete) return { ...old, access: "unreadable" };
  return { ...old, disposition: "excluded", reason: "left_approved_tree", access: "gone" };
}

/** Each facet needs its own statement about this exact version. None implies another. */
function attest(
  records: readonly InventoryRecord[],
  statements: readonly Attestation[],
  unresolved: Unresolved[],
): InventoryRecord[] {
  const known = new Set(records.map((r) => r.id));
  for (const a of statements) {
    if (!known.has(a.recordId)) {
      unresolved.push({
        code: "attestation_without_record",
        subject: a.recordId,
        detail: a.facet,
      });
    }
  }
  return records.map((r) => {
    const mine = statements
      .filter((a) => a.recordId === r.id)
      .sort((a, b) => (a.at < b.at ? -1 : 1));
    const states: Record<Facet, FacetState> = { ...UNKNOWN };
    const by: Partial<Record<Facet, string>> = {};
    for (const a of mine) {
      states[a.facet] = a.version === r.version ? a.value : "stale";
      by[a.facet] = a.principal;
    }
    if (states.approved === "yes") {
      const blocked =
        states.verified !== "yes"
          ? "not verified"
          : states.rightsQualified !== "yes"
            ? "rights not qualified"
            : by.approved === by.verified
              ? "approver also verified it"
              : r.disposition !== "accepted"
                ? `disposition is ${r.disposition}`
                : null;
      if (blocked !== null) {
        states.approved = "unknown";
        unresolved.push({ code: "approval_not_effective", subject: r.id, detail: blocked });
      }
    }
    return { ...r, states: { discovered: "yes", ...states } };
  });
}

function fileCounts(input: InventoryInput): CountCheck[] {
  const { listing } = input;
  return (["document", "spreadsheet"] as const).map((kind) => {
    const files = listing.files.filter((f) => f.kind === kind && f.ancestry[0] === listing.rootId);
    const expected = input.expectedFiles[kind];
    if (!listing.complete) {
      return {
        name: kind,
        expected,
        result: "not_verified",
        reason: "listing_incomplete",
        observed: null,
      };
    }
    const distinct = new Set(files.map((f) => f.digest ?? f.fileId)).size;
    const observed = { rows: files.length, filled: files.length, blank: 0, distinct };
    const ok = files.length === expected;
    return {
      name: kind,
      expected,
      result: ok ? "matched" : "mismatched",
      reason: ok ? "counted" : "count_differs",
      observed,
    };
  });
}

function rangeCount(range: RangeInput): CountCheck {
  const { name, expected, read } = range;
  parseColumnRange(range.range);
  if (read.state !== "read") {
    return { name, expected, result: "not_verified", reason: read.state, observed: null };
  }
  const filled = read.cells.map((c) => normaliseTitle(c ?? "")).filter((t) => t !== "");
  const ok = filled.length === expected;
  return {
    name,
    expected,
    result: ok ? "matched" : "mismatched",
    reason: ok ? "counted" : "count_differs",
    observed: {
      rows: read.cells.length,
      filled: filled.length,
      blank: read.cells.length - filled.length,
      distinct: new Set(filled).size,
    },
  };
}

function seriesIds(source: SeriesInput, series: InventoryInput["series"]) {
  const width = String(series.last).length;
  const pattern = new RegExp(`^${series.prefix}[-\\s]?0*(\\d+)$`, "i");
  const aliases: { from: string; to: string }[] = [];
  const ids: string[] = [];
  const foreign: string[] = [];
  for (const raw of source.read.state === "read" ? source.read.ids : []) {
    const n = pattern.exec(raw.trim())?.[1];
    if (n === undefined) {
      foreign.push(raw);
      continue;
    }
    const id = `${series.prefix}-${n.padStart(width, "0")}`;
    if (id !== raw) aliases.push({ from: raw, to: id });
    ids.push(id);
  }
  return { ids, aliases, foreign };
}

function checkSeries(source: SeriesInput, series: InventoryInput["series"]): SeriesCheck {
  const none = { missing: [], unexpected: [], repeated: [], aliases: [] };
  if (source.read.state !== "read") {
    return { name: source.name, result: "not_verified", reason: source.read.state, ...none };
  }
  const width = String(series.last).length;
  const wanted = Array.from(
    { length: series.last - series.first + 1 },
    (_, i) => `${series.prefix}-${String(series.first + i).padStart(width, "0")}`,
  );
  const { ids, aliases, foreign } = seriesIds(source, series);
  const missing = wanted.filter((w) => !ids.includes(w));
  const unexpected = [...new Set(ids.filter((id) => !wanted.includes(id))), ...foreign].sort();
  const repeated = [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))].sort();
  const ok = missing.length + unexpected.length + repeated.length === 0;
  return {
    name: source.name,
    result: ok ? "matched" : "mismatched",
    reason: ok ? "complete" : "series_differs",
    missing,
    unexpected,
    repeated,
    aliases,
    ...(source.read.source === undefined ? {} : { source: source.read.source }),
  };
}

function compareSeries(input: InventoryInput, unresolved: Unresolved[]): void {
  const read = input.series.sources.filter((s) => s.read.state === "read");
  for (const [i, a] of read.entries()) {
    for (const b of read.slice(i + 1)) {
      const x = new Set(seriesIds(a, input.series).ids);
      const y = new Set(seriesIds(b, input.series).ids);
      for (const id of [...new Set([...x, ...y])].sort()) {
        if (x.has(id) === y.has(id)) continue;
        unresolved.push({
          code: "series_sources_disagree",
          subject: id,
          detail: `only in ${x.has(id) ? a.name : b.name}`,
        });
      }
    }
  }
}

function diff(
  before: ReadonlyMap<string, InventoryRecord>,
  after: readonly InventoryRecord[],
): Changes {
  const added: string[] = [];
  const changed: string[] = [];
  // When it was looked at is not a change to the thing itself.
  const content = (r: InventoryRecord): string =>
    JSON.stringify({ ...r, provenance: { ...r.provenance, observedAt: "" } });
  for (const r of after) {
    const old = before.get(r.id);
    if (old === undefined) added.push(r.id);
    else if (content(old) !== content(r)) changed.push(r.id);
  }
  return { added, changed, unchanged: after.length - added.length - changed.length };
}

const CODES = new Set([
  ...["matched", "mismatched", "not_verified", "yes", "no", "unknown", "stale"],
  ...["counted", "count_differs", "listing_incomplete", "complete", "series_differs"],
  ...["access_denied", "missing", "not_attempted", "interrupted"],
]);
/** Input decides these strings, so only codes this package knows leave as they are. */
const code = (value: string): string => (CODES.has(value) ? value : "other");

/**
 * Totals only: safe to publish because it carries no title, ID, link or cell. Ranges and series
 * are numbered, because their names come from private documents.
 */
export function publicSummary(inventory: Inventory) {
  const tally = (values: readonly string[]): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const v of [...values].sort()) out[v] = (out[v] ?? 0) + 1;
    return out;
  };
  const of = (kind: InventoryRecord["kind"]) => {
    const some = inventory.records.filter((r) => r.kind === kind);
    return {
      total: some.length,
      dispositions: tally(some.map((r) => r.disposition)),
      states: Object.fromEntries(FACETS.map((f) => [f, tally(some.map((r) => code(r.states[f])))])),
    };
  };
  return {
    schema: "inventory-summary/1" as const,
    observedAt: Number.isNaN(Date.parse(inventory.observedAt))
      ? null
      : new Date(inventory.observedAt).toISOString(),
    register: inventory.register,
    files: of("file"),
    rows: of("row"),
    counts: inventory.counts.map((c, i) => ({
      name: c.name === "document" || c.name === "spreadsheet" ? c.name : `count ${i + 1}`,
      // Text here would become null.
      expected: Math.round(c.expected),
      result: c.result,
      reason: code(c.reason),
    })),
    series: inventory.series.map((s, i) => ({
      name: `source ${i + 1}`,
      result: s.result,
      missing: s.missing.length,
      unexpected: s.unexpected.length,
      repeated: s.repeated.length,
    })),
    unresolved: tally(inventory.unresolved.map((u) => u.code)),
  };
}
