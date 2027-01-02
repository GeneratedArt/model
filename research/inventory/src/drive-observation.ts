import {
  DriveError,
  type DriveFile,
  type DriveProvider,
} from "../../../packages/ingest-drive/src/provider.ts";
import type { GoogleDriveProvider } from "../../../packages/ingest-drive/src/google.ts";
import { witnessLocation } from "../../../packages/ingest-drive/src/ancestry.ts";
import { permits, type RightsPort } from "../../../packages/ingest-drive/src/rights.ts";
import { parseColumnRange } from "./reconcile.ts";
import type {
  InventoryInput,
  Listing,
  RangeRead,
  RegisterRead,
  SeriesInput,
  Unavailable,
} from "./types.ts";

export interface Column {
  readonly fileId: string;
  readonly tab: string;
  readonly range: string;
}

export type PrioritySource =
  | ({ readonly kind: "column" } & Column)
  | { readonly kind: "document"; readonly fileId: string; readonly tab: string };

export interface InventoryRecipe {
  readonly catalogue: Omit<Column, "range">;
  readonly aiModels: Omit<Column, "range">;
  readonly priorities: readonly [PrioritySource, PrioritySource];
  /** Field positions in the existing register, once an operator identifies it. */
  readonly register: {
    readonly historicalIds: Column;
    readonly fileIds?: Column;
    readonly supersededBy?: Column;
  } | null;
}

type Provider = DriveProvider & Pick<GoogleDriveProvider, "readInventoryColumn">;

const unavailable = (error: unknown): Unavailable => {
  if (!(error instanceof DriveError)) return "interrupted";
  if (error.code === "access_denied") return "access_denied";
  return error.code === "not_found" ? "missing" : "interrupted";
};

/** Reconciles only operator-selected sources of the existing register and historical claims. */
export async function collectDriveObservation(
  provider: Provider,
  listing: Listing,
  recipe: InventoryRecipe,
  rights: RightsPort,
  now: () => string,
): Promise<InventoryInput> {
  const observed = new Map(listing.files.map((file) => [file.fileId, file]));
  const unreadable = new Set(listing.inaccessible.map((file) => file.fileId));
  const fileAt = async (fileId: string, kind: "spreadsheet" | "document") => {
    const listed = observed.get(fileId);
    if (listed === undefined)
      throw new DriveError(listing.complete ? "not_found" : "access_denied");
    const parentId = listed.ancestry.at(-1);
    if (
      listed.kind !== kind ||
      listed.revision === null ||
      listed.ancestry[0] !== listing.rootId ||
      parentId === undefined ||
      unreadable.has(fileId) ||
      listed.ancestry.some((id) => unreadable.has(id))
    )
      throw new DriveError("access_denied");
    const current = await witnessLocation(provider, listing.rootId, {
      fileId,
      revision: listed.revision,
      kind,
      parentId,
    });
    if (current.ancestry.join("/") !== listed.ancestry.join("/"))
      throw new DriveError("access_denied");
    return current.file;
  };
  const permission = (file: Pick<DriveFile, "fileId" | "revision">) =>
    permits(rights, file.fileId, "evaluate", now(), file.revision);
  const column = async (locator: Column): Promise<RangeRead> => {
    if (!listing.complete) return { state: "interrupted" };
    try {
      const file = await fileAt(locator.fileId, "spreadsheet");
      if (!permission(file)) return { state: "access_denied" };
      const value = await provider.readInventoryColumn(
        file,
        locator.tab,
        locator.range,
        async (current) => {
          await fileAt(current.fileId, "spreadsheet");
          return permission(current);
        },
      );
      if (value.revision !== file.revision || value.fileId !== file.fileId || !permission(file))
        return { state: "access_denied" };
      const { first, last } = parseColumnRange(locator.range);
      if (value.cells.length !== last - first + 1) return { state: "interrupted" };
      return { state: "read", ...value };
    } catch (error) {
      return { state: unavailable(error) };
    }
  };
  const priority = async (source: PrioritySource, index: number): Promise<SeriesInput> => {
    const name = `historical-ci-source-${index + 1}`;
    if (!listing.complete) return { name, read: { state: "interrupted" } };
    try {
      if (source.kind === "column") {
        const result = await column(source);
        if (result.state !== "read") return { name, read: result };
        return {
          name,
          read: {
            state: "read",
            ids: result.cells.flatMap((cell) => (cell?.trim() ? [cell.trim()] : [])),
            source: {
              fileId: result.fileId,
              revision: result.revision,
              tab: source.tab,
              range: source.range,
            },
          },
        };
      }
      const file = await fileAt(source.fileId, "document");
      if (!permission(file)) return { name, read: { state: "access_denied" } };
      const value = await provider.export(file);
      await fileAt(source.fileId, "document");
      if (!permission(file) || value.revision !== file.revision)
        return { name, read: { state: "access_denied" } };
      const sections = value.sections.filter((section) => section.tab === source.tab);
      if (sections.length !== 1 || sections[0]?.kind !== "text")
        return { name, read: { state: "missing" } };
      const ids = [...sections[0].text.matchAll(/\bCI[- ]?\d{1,4}\b/giu)].map(([id]) => id);
      return {
        name,
        read: {
          state: "read",
          ids,
          source: { fileId: file.fileId, revision: file.revision, tab: source.tab, range: null },
        },
      };
    } catch (error) {
      return { name, read: { state: unavailable(error) } };
    }
  };
  const register = async (): Promise<RegisterRead> => {
    if (recipe.register === null) return { state: "not_attempted" };
    const { historicalIds, fileIds, supersededBy } = recipe.register;
    const rows = (range: string) => range.replace(/[A-Z]/gu, "");
    for (const other of [fileIds, supersededBy]) {
      if (
        other !== undefined &&
        (other.fileId !== historicalIds.fileId ||
          other.tab !== historicalIds.tab ||
          rows(other.range) !== rows(historicalIds.range))
      )
        return { state: "interrupted" };
    }
    const historical = await column(historicalIds);
    if (historical.state !== "read") return historical;
    const mapped = fileIds === undefined ? null : await column(fileIds);
    const superseded = supersededBy === undefined ? null : await column(supersededBy);
    for (const result of [mapped, superseded]) {
      if (result === null) continue;
      if (result.state !== "read") return { state: result.state };
      if (
        result.revision !== historical.revision ||
        result.cells.length !== historical.cells.length
      )
        return { state: "interrupted" };
    }
    const ids = historical.cells.map((cell) => cell?.trim());
    const fileAtRow = (n: number) =>
      mapped?.state === "read" ? mapped.cells[n]?.trim() || null : null;
    const supersededAtRow = (n: number) =>
      superseded?.state === "read" ? superseded.cells[n]?.trim() || null : null;
    if (ids.some((id, n) => !id && (fileAtRow(n) || supersededAtRow(n))))
      return { state: "interrupted" };
    const entries = ids.flatMap((historicalId, n) =>
      historicalId
        ? [{ historicalId, fileId: fileAtRow(n), supersededBy: supersededAtRow(n) }]
        : [],
    );
    return { state: "read", fileId: historical.fileId, revision: historical.revision, entries };
  };
  const catalogue = { ...recipe.catalogue, range: "B6:B179" };
  const aiModels = { ...recipe.aiModels, range: "B8:B257" };
  const catalogueRead = await column(catalogue);
  const modelsRead = await column(aiModels);
  const registerRead = await register();
  const priorities = [
    await priority(recipe.priorities[0], 0),
    await priority(recipe.priorities[1], 1),
  ];
  const finalRange = (read: RangeRead): RangeRead =>
    read.state === "read" && !permission(read) ? { state: "access_denied" } : read;
  return {
    listing,
    expectedFiles: { document: 60, spreadsheet: 2 },
    ranges: [
      {
        name: "historical-catalogue",
        tab: catalogue.tab,
        range: catalogue.range,
        expected: 174,
        read: finalRange(catalogueRead),
      },
      {
        name: "historical-ai-models",
        tab: aiModels.tab,
        range: aiModels.range,
        expected: 250,
        read: finalRange(modelsRead),
      },
    ],
    register:
      registerRead.state === "read" && !permission(registerRead)
        ? { state: "access_denied" }
        : registerRead,
    series: {
      prefix: "CI",
      first: 1,
      last: 42,
      sources: priorities.map(({ name, read }) => ({
        name,
        read:
          read.state === "read" && (read.source === undefined || !permission(read.source))
            ? { state: "access_denied" }
            : read,
      })),
    },
    attestations: [],
  };
}
