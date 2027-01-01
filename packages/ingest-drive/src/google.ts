import {
  DriveError,
  type Change,
  type ChangePage,
  type DriveFile,
  type DriveProvider,
  type Extract,
  type FileKind,
  type Page,
  type Section,
} from "./provider.ts";
import { witnessLocation } from "./ancestry.ts";

type Json = Record<string, unknown>;
const HOSTS = new Set(["www.googleapis.com", "docs.googleapis.com", "sheets.googleapis.com"]);
const KINDS: Record<string, FileKind> = {
  "application/vnd.google-apps.folder": "folder",
  "application/vnd.google-apps.document": "document",
  "application/vnd.google-apps.spreadsheet": "spreadsheet",
  "application/pdf": "pdf",
  "application/vnd.google-apps.shortcut": "shortcut",
};
const FIELDS = "id,name,mimeType,parents,modifiedTime,version,trashed,shortcutDetails(targetId)";

const obj = (v: unknown): Json =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : {};
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

function need(v: unknown): string {
  const s = str(v);
  if (s === null) throw new DriveError("unexpected_response");
  return s;
}

function id(v: string): string {
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(v)) throw new DriveError("unexpected_response");
  return v;
}

const MiB = 1024 * 1024;

export interface PdfExtractor {
  /** The host supplies an approved disposable, offline PDF text extractor. */
  extract(bytes: Uint8Array): Promise<readonly string[]>;
}

async function boundedBody(response: Response, maxBytes: number): Promise<Buffer> {
  const body: unknown = response.body;
  if (!(body instanceof ReadableStream)) throw new DriveError("unexpected_response");
  const reader = (body as ReadableStream<unknown>).getReader();
  const parts: Uint8Array[] = [];
  let length = 0;
  try {
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      if (!(part.value instanceof Uint8Array)) throw new DriveError("unexpected_response");
      length += part.value.byteLength;
      if (length > maxBytes || parts.length >= 16_384) throw new DriveError("unexpected_response");
      parts.push(part.value);
    }
    return Buffer.concat(parts, length);
  } catch {
    void reader.cancel().catch(() => undefined);
    throw new DriveError("unexpected_response");
  } finally {
    reader.releaseLock();
  }
}

/**
 * Google Drive over an injected `fetch`. Every request is a GET to one of three hosts and
 * redirects are refused. The token needs the `drive.readonly` scope and nothing wider.
 */
export class GoogleDriveProvider implements DriveProvider {
  readonly name: DriveProvider["name"];
  readonly #fetch: typeof fetch;
  readonly #token: () => Promise<string>;

  readonly #pdf: PdfExtractor | undefined;
  readonly #scope: { rootId: string; sharedDriveId?: string } | undefined;

  constructor(options: {
    fetch: typeof fetch;
    token: () => Promise<string>;
    pdf?: PdfExtractor;
    scope?: { rootId: string; sharedDriveId?: string };
  }) {
    this.#fetch = options.fetch;
    this.name = options.fetch === globalThis.fetch ? "drive" : "synthetic";
    this.#pdf = options.pdf;
    this.#token = options.token;
    const { scope } = options;
    if (scope !== undefined) {
      id(scope.rootId);
      if (scope.sharedDriveId !== undefined) id(scope.sharedDriveId);
      this.#scope = { ...scope };
    }
  }

  async #request(
    host: string,
    path: string,
    params: Record<string, string | string[]>,
    accept: string,
  ): Promise<Response> {
    const url = new URL(path, `https://${host}`);
    if (url.protocol !== "https:" || !HOSTS.has(url.hostname))
      throw new DriveError("unexpected_response");
    for (const [k, v] of Object.entries(params)) {
      for (const one of Array.isArray(v) ? v : [v]) url.searchParams.append(k, one);
    }
    try {
      return await this.#fetch(url, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
        headers: { authorization: `Bearer ${await this.#token()}`, accept },
      });
    } catch {
      throw new DriveError("unavailable");
    }
  }

  async #get(host: string, path: string, params: Record<string, string | string[]>): Promise<Json> {
    const response = await this.#request(host, path, params, "application/json");
    let parsed: unknown;
    try {
      const bytes = await boundedBody(response, response.ok ? 16 * MiB : 64 * 1024);
      parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      parsed = null;
    }
    const body = obj(parsed);
    if (response.ok) {
      // A cut-off answer must not read as an empty one.
      if (parsed === null || body !== parsed) throw new DriveError("unexpected_response");
      return body;
    }
    const reasons = arr(obj(body["error"])["errors"]).map((e) => obj(e)["reason"]);
    const limited = reasons.some((r) => typeof r === "string" && /rateLimitExceeded/i.test(r));
    if (response.status === 429 || limited) throw new DriveError("rate_limited");
    if (response.status === 401 || response.status === 403) throw new DriveError("access_denied");
    if (response.status === 404) throw new DriveError("not_found");
    if (response.status === 410) throw new DriveError("cursor_expired");
    throw new DriveError(response.status >= 500 ? "unavailable" : "unexpected_response");
  }

  #file(value: unknown): DriveFile {
    const f = obj(value);
    const parents = arr(f["parents"]);
    return {
      fileId: id(need(f["id"])),
      title: str(f["name"]) ?? "",
      kind: KINDS[need(f["mimeType"])] ?? "other",
      // A file with two parents could be both inside and outside the approved tree.
      parentId: parents.length === 1 ? str(parents[0]) : null,
      modifiedAt: new Date(need(f["modifiedTime"])).toISOString(),
      revision: need(f["version"]),
      trashed: f["trashed"] === true,
      shortcutTarget: str(obj(f["shortcutDetails"])["targetId"]),
    };
  }

  async getFile(fileId: string): Promise<DriveFile> {
    const file = this.#file(
      await this.#get("www.googleapis.com", `/drive/v3/files/${id(fileId)}`, {
        fields: FIELDS,
        supportsAllDrives: "true",
      }),
    );
    if (file.fileId !== fileId) throw new DriveError("unexpected_response");
    return file;
  }

  async listChildren(folderId: string, pageToken: string | null): Promise<Page<DriveFile>> {
    const folder = this.#scope === undefined ? null : await this.getFile(folderId);
    if (folder !== null && (folder.kind !== "folder" || folder.trashed))
      throw new DriveError("access_denied");
    const before =
      folder !== null && folderId !== this.#scope?.rootId ? await this.#witness(folder) : null;
    const body = await this.#get("www.googleapis.com", "/drive/v3/files", {
      q: `'${id(folderId)}' in parents and trashed = false`,
      fields: `nextPageToken,incompleteSearch,files(${FIELDS})`,
      pageSize: "200",
      supportsAllDrives: "true",
      includeItemsFromAllDrives: "true",
      ...(this.#scope?.sharedDriveId === undefined
        ? {}
        : { corpora: "drive", driveId: this.#scope.sharedDriveId }),
      ...(pageToken === null ? {} : { pageToken }),
    });
    // A partial answer would later look like deleted files.
    if (body["incompleteSearch"] === true) throw new DriveError("unavailable");
    if (!Array.isArray(body["files"])) throw new DriveError("unexpected_response");
    if (folder !== null) {
      if (before === null) await this.#sameRevision(folder);
      else await this.#witness(folder, before.ancestry);
    }
    return { items: body["files"].map((f) => this.#file(f)), next: str(body["nextPageToken"]) };
  }

  async startCursor(): Promise<string> {
    const path = "/drive/v3/changes/startPageToken";
    const body = await this.#get("www.googleapis.com", path, {
      supportsAllDrives: "true",
      ...(this.#scope?.sharedDriveId === undefined ? {} : { driveId: this.#scope.sharedDriveId }),
    });
    return need(body["startPageToken"]);
  }

  async listChanges(token: string): Promise<ChangePage> {
    const body = await this.#get("www.googleapis.com", "/drive/v3/changes", {
      pageToken: token,
      pageSize: "200",
      fields: `nextPageToken,newStartPageToken,changes(changeType,fileId,removed,file(${FIELDS}))`,
      includeRemoved: "true",
      supportsAllDrives: "true",
      includeItemsFromAllDrives: "true",
      ...(this.#scope?.sharedDriveId === undefined ? {} : { driveId: this.#scope.sharedDriveId }),
    });
    if (!Array.isArray(body["changes"])) throw new DriveError("unexpected_response");
    const items = body["changes"].flatMap((c): Change[] => {
      const change = obj(c);
      if (change["changeType"] === "drive") return [];
      const fileId = id(need(change["fileId"]));
      const gone = change["removed"] === true || change["file"] === undefined;
      const file = gone ? null : this.#file(change["file"]);
      if (file !== null && file.fileId !== fileId) throw new DriveError("unexpected_response");
      return [{ fileId, file }];
    });
    const next = str(body["nextPageToken"]);
    return { items, next, cursor: next === null ? need(body["newStartPageToken"]) : null };
  }

  async #sameRevision(file: DriveFile) {
    const observed = await this.getFile(file.fileId);
    if (
      observed.trashed ||
      observed.kind !== file.kind ||
      observed.parentId !== file.parentId ||
      observed.revision !== file.revision
    )
      throw new DriveError("unavailable");
    return observed;
  }

  async export(file: DriveFile): Promise<Extract> {
    const before = await this.#witness(file);
    let sections: Section[];
    switch (file.kind) {
      case "document":
        sections = await this.#document(file.fileId);
        break;
      case "spreadsheet":
        sections = await this.#spreadsheet(file.fileId);
        break;
      case "pdf":
        sections = await this.#pdfText(file.fileId);
        break;
      default:
        throw new DriveError("unavailable");
    }
    await this.#witness(file, before.ancestry);
    return { revision: file.revision, sections };
  }

  async #witness(file: DriveFile, previous?: readonly string[]) {
    const rootId = this.#scope?.rootId;
    if (rootId === undefined) {
      return { file: await this.#sameRevision(file), ancestry: [] };
    }
    const current = await witnessLocation(this, rootId, file);
    if (previous !== undefined && current.ancestry.join("/") !== previous.join("/"))
      throw new DriveError("access_denied");
    return current;
  }

  /** Exact single-column read for the inventory reconciler, with a live host grant. */
  async readInventoryColumn(
    file: DriveFile,
    tab: string,
    range: string,
    current: (file: DriveFile) => Promise<boolean>,
  ): Promise<{ fileId: string; revision: string; cells: (string | null)[] }> {
    const parsed = /^([A-Z]{1,3})([1-9][0-9]{0,6}):([A-Z]{1,3})([1-9][0-9]{0,6})$/u.exec(range);
    const rows = Number(parsed?.[4]) - Number(parsed?.[2]) + 1;
    if (
      file.kind !== "spreadsheet" ||
      !parsed ||
      parsed[1] !== parsed[3] ||
      rows < 1 ||
      rows > 5000 ||
      !tab ||
      tab.length > 200 ||
      !tab.isWellFormed()
    )
      throw new DriveError("unexpected_response");
    const verify = async (previous?: readonly string[]) => {
      const observed = await this.#witness(file, previous);
      const allowed: unknown = await current(observed.file).catch(() => false);
      if (allowed !== true) throw new DriveError("access_denied");
      return observed.ancestry;
    };
    const before = await verify();
    const escaped = `'${tab.replaceAll("'", "''")}'!${range}`;
    const body = await this.#get(
      "sheets.googleapis.com",
      `/v4/spreadsheets/${id(file.fileId)}/values:batchGet`,
      {
        ranges: escaped,
        majorDimension: "ROWS",
        valueRenderOption: "FORMATTED_VALUE",
      },
    );
    const blocks = arr(body["valueRanges"]);
    const value = obj(blocks[0]);
    if (
      blocks.length !== 1 ||
      ![escaped, `${tab}!${range}`].includes(String(value["range"])) ||
      (value["values"] !== undefined && !Array.isArray(value["values"]))
    )
      throw new DriveError("unexpected_response");
    const entries = arr(value["values"]);
    if (
      entries.length > rows ||
      entries.some(
        (row) =>
          !Array.isArray(row) ||
          row.length > 1 ||
          row.some((cell: unknown) => typeof cell !== "string"),
      )
    )
      throw new DriveError("unexpected_response");
    await verify(before);
    return {
      fileId: file.fileId,
      revision: file.revision,
      cells: Array.from(
        { length: rows },
        (_, i) => (entries[i] as string[] | undefined)?.[0] ?? null,
      ),
    };
  }

  async #pdfText(fileId: string): Promise<Section[]> {
    if (!this.#pdf) throw new DriveError("unavailable");
    const response = await this.#request(
      "www.googleapis.com",
      `/drive/v3/files/${id(fileId)}`,
      {
        alt: "media",
        supportsAllDrives: "true",
      },
      "application/pdf",
    );
    if (response.status === 401 || response.status === 403) throw new DriveError("access_denied");
    if (response.status === 404) throw new DriveError("not_found");
    if (response.status === 429) throw new DriveError("rate_limited");
    if (!response.ok) throw new DriveError("unavailable");
    if (response.headers.get("content-type")?.split(";")[0] !== "application/pdf")
      throw new DriveError("unexpected_response");
    const bytes = await boundedBody(response, 8 * MiB);
    if (bytes.subarray(0, 5).toString("ascii") !== "%PDF-")
      throw new DriveError("unexpected_response");
    let raw: unknown;
    try {
      raw = await this.#pdf.extract(bytes);
    } catch {
      throw new DriveError("unavailable");
    }
    if (!Array.isArray(raw)) throw new DriveError("unexpected_response");
    const pages: readonly unknown[] = raw;
    if (
      !pages.length ||
      pages.length > 500 ||
      !pages.every((page): page is string => typeof page === "string" && page.isWellFormed()) ||
      pages.reduce((total, page) => total + Buffer.byteLength(page), 0) > 4 * MiB
    )
      throw new DriveError("unexpected_response");
    return pages.map((text, index) => ({ kind: "text", tab: `page ${index + 1}`, text }));
  }

  async #document(fileId: string): Promise<Section[]> {
    const body = await this.#get("docs.googleapis.com", `/v1/documents/${id(fileId)}`, {
      includeTabsContent: "true",
    });
    if (!Array.isArray(body["tabs"])) throw new DriveError("unexpected_response");
    const out: Section[] = [];
    const visit = (tab: Json): void => {
      const title = str(obj(tab["tabProperties"])["title"]);
      const content = obj(obj(tab["documentTab"])["body"])["content"];
      out.push({ kind: "text", tab: title, text: blocks(content) });
      for (const child of arr(tab["childTabs"])) visit(obj(child));
    };
    for (const tab of body["tabs"]) visit(obj(tab));
    return out;
  }

  async #spreadsheet(fileId: string): Promise<Section[]> {
    const path = `/v4/spreadsheets/${id(fileId)}`;
    const meta = await this.#get("sheets.googleapis.com", path, {
      fields: "sheets.properties(title,sheetType)",
    });
    if (!Array.isArray(meta["sheets"])) throw new DriveError("unexpected_response");
    const titles = meta["sheets"]
      .map((s) => obj(obj(s)["properties"]))
      .filter((p) => p["sheetType"] === undefined || p["sheetType"] === "GRID")
      .map((p) => need(p["title"]));
    if (titles.length === 0) return [];
    const body = await this.#get("sheets.googleapis.com", `${path}/values:batchGet`, {
      ranges: titles.map((t) => `'${t.replaceAll("'", "''")}'`),
      majorDimension: "ROWS",
      valueRenderOption: "FORMATTED_VALUE",
    });
    const values = arr(body["valueRanges"]);
    if (values.length !== titles.length) throw new DriveError("unexpected_response");
    return titles.map((tab, i) => ({
      kind: "table",
      tab,
      rows: arr(obj(values[i])["values"]).map((row) =>
        arr(row).map((c) => (typeof c === "string" ? c : JSON.stringify(c))),
      ),
    }));
  }
}

function blocks(content: unknown): string {
  let out = "";
  for (const element of arr(content)) {
    const { paragraph, table } = obj(element);
    if (paragraph !== undefined) {
      const text = arr(obj(paragraph)["elements"])
        .map((e) => str(obj(obj(e)["textRun"])["content"]) ?? "")
        .join("");
      out += text;
      // A heading stands apart from the text below it.
      const style = str(obj(obj(paragraph)["paragraphStyle"])["namedStyleType"]);
      if (style !== null && style !== "NORMAL_TEXT") out += "\n";
    }
    for (const row of arr(obj(table)["tableRows"])) {
      const cells = arr(obj(row)["tableCells"]).map((c) =>
        blocks(obj(c)["content"]).trim().replace(/\s+/g, " "),
      );
      out += `${cells.join("\t")}\n`;
    }
  }
  return out;
}
