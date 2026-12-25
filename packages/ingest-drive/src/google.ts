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

type Json = Record<string, unknown>;
const HOSTS = new Set(["www.googleapis.com", "docs.googleapis.com", "sheets.googleapis.com"]);
const KINDS: Record<string, FileKind> = {
  "application/vnd.google-apps.folder": "folder",
  "application/vnd.google-apps.document": "document",
  "application/vnd.google-apps.spreadsheet": "spreadsheet",
  "application/vnd.google-apps.shortcut": "shortcut",
};
const FIELDS = "id,name,mimeType,parents,modifiedTime,version,trashed,shortcutDetails(targetId)";

const obj = (v: unknown): Json => (typeof v === "object" && v !== null ? (v as Json) : {});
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

/**
 * Google Drive over an injected `fetch`. Every request is a GET to one of three hosts and
 * redirects are refused. The token needs the `drive.readonly` scope and nothing wider.
 */
export class GoogleDriveProvider implements DriveProvider {
  readonly name = "drive" as const;
  readonly #fetch: typeof fetch;
  readonly #token: () => Promise<string>;

  constructor(options: { fetch: typeof fetch; token: () => Promise<string> }) {
    this.#fetch = options.fetch;
    this.#token = options.token;
  }

  async #get(host: string, path: string, params: Record<string, string | string[]>): Promise<Json> {
    const url = new URL(path, `https://${host}`);
    if (!HOSTS.has(url.hostname)) throw new DriveError("unexpected_response");
    for (const [k, v] of Object.entries(params)) {
      for (const one of Array.isArray(v) ? v : [v]) url.searchParams.append(k, one);
    }
    let response: Response;
    try {
      response = await this.#fetch(url, {
        method: "GET",
        redirect: "error",
        headers: { authorization: `Bearer ${await this.#token()}`, accept: "application/json" },
      });
    } catch {
      throw new DriveError("unavailable");
    }
    const parsed: unknown = await response.json().catch(() => null);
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
    return this.#file(
      await this.#get("www.googleapis.com", `/drive/v3/files/${id(fileId)}`, {
        fields: FIELDS,
        supportsAllDrives: "true",
      }),
    );
  }

  async listChildren(folderId: string, pageToken: string | null): Promise<Page<DriveFile>> {
    const body = await this.#get("www.googleapis.com", "/drive/v3/files", {
      q: `'${id(folderId)}' in parents and trashed = false`,
      fields: `nextPageToken,incompleteSearch,files(${FIELDS})`,
      pageSize: "200",
      supportsAllDrives: "true",
      includeItemsFromAllDrives: "true",
      ...(pageToken === null ? {} : { pageToken }),
    });
    // A partial answer would later look like deleted files.
    if (body["incompleteSearch"] === true) throw new DriveError("unavailable");
    if (!Array.isArray(body["files"])) throw new DriveError("unexpected_response");
    return { items: body["files"].map((f) => this.#file(f)), next: str(body["nextPageToken"]) };
  }

  async startCursor(): Promise<string> {
    const path = "/drive/v3/changes/startPageToken";
    const body = await this.#get("www.googleapis.com", path, { supportsAllDrives: "true" });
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
    });
    if (!Array.isArray(body["changes"])) throw new DriveError("unexpected_response");
    const items = body["changes"].flatMap((c): Change[] => {
      const change = obj(c);
      if (change["changeType"] === "drive") return [];
      const fileId = id(need(change["fileId"]));
      const gone = change["removed"] === true || change["file"] === undefined;
      return [{ fileId, file: gone ? null : this.#file(change["file"]) }];
    });
    const next = str(body["nextPageToken"]);
    return { items, next, cursor: next === null ? need(body["newStartPageToken"]) : null };
  }

  async export(file: DriveFile): Promise<Extract> {
    const before = await this.getFile(file.fileId);
    const sections =
      file.kind === "document"
        ? await this.#document(file.fileId)
        : await this.#spreadsheet(file.fileId);
    const after = await this.getFile(file.fileId);
    // Text read while somebody was editing has no revision to cite.
    if (before.revision !== after.revision) throw new DriveError("unavailable");
    return { revision: after.revision, sections };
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
