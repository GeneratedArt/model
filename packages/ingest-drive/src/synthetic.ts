import {
  DriveError,
  type Change,
  type ChangePage,
  type DriveErrorCode,
  type DriveFile,
  type DriveProvider,
  type Extract,
  type Page,
  type Section,
} from "./provider.ts";

interface Entry {
  file: DriveFile;
  sections: Section[];
}

type Call = "getFile" | "listChildren" | "startCursor" | "listChanges" | "export";

/** An in-memory Drive for tests. Mutators model what other people do to the folder. */
export class SyntheticDrive implements DriveProvider {
  readonly name = "synthetic" as const;
  readonly calls: { call: Call; id: string }[] = [];
  readonly #files = new Map<string, Entry>();
  readonly #denied = new Set<string>();
  readonly #log: string[] = [];
  readonly #pageSize: number;
  #faults: { call: Call; after: number; code: DriveErrorCode; times: number }[] = [];
  #clock = 0;
  #expired = false;

  constructor(pageSize = 2) {
    this.#pageSize = pageSize;
  }

  put(
    fileId: string,
    parentId: string | null,
    kind: DriveFile["kind"],
    options: { title?: string; sections?: Section[]; target?: string } = {},
  ): void {
    this.#files.set(fileId, {
      file: {
        fileId,
        title: options.title ?? fileId,
        kind,
        parentId,
        modifiedAt: this.#tick(),
        revision: "1",
        trashed: false,
        shortcutTarget: options.target ?? null,
      },
      sections: options.sections ?? [],
    });
    this.#log.push(fileId);
  }

  edit(fileId: string, sections: Section[]): void {
    this.#update(fileId, {}, sections);
  }
  move(fileId: string, parentId: string | null): void {
    this.#update(fileId, { parentId });
  }
  trash(fileId: string): void {
    this.#update(fileId, { trashed: true });
  }
  delete(fileId: string): void {
    this.#files.delete(fileId);
    this.#log.push(fileId);
  }
  deny(fileId: string): void {
    this.#denied.add(fileId);
    this.#log.push(fileId);
  }
  allow(fileId: string): void {
    this.#denied.delete(fileId);
    this.#log.push(fileId);
  }
  expireCursor(): void {
    this.#expired = true;
  }
  /** Fail `call` once `after` more calls of it have succeeded. */
  fail(call: Call, code: DriveErrorCode, after = 0, times = 1): void {
    this.#faults.push({ call, after, code, times });
  }

  #tick(): string {
    this.#clock += 1;
    return new Date(Date.UTC(2026, 0, 1) + this.#clock * 60_000).toISOString();
  }
  #update(fileId: string, patch: Partial<DriveFile>, sections?: Section[]): void {
    const entry = this.#files.get(fileId);
    if (entry === undefined) throw new Error("no such synthetic file");
    const revision = String(Number(entry.file.revision) + 1);
    this.#files.set(fileId, {
      file: { ...entry.file, ...patch, revision, modifiedAt: this.#tick() },
      sections: sections ?? entry.sections,
    });
    this.#log.push(fileId);
  }
  #call(call: Call, id: string): void {
    this.calls.push({ call, id });
    for (const f of this.#faults.filter((x) => x.call === call)) {
      if (f.after > 0) {
        f.after -= 1;
        continue;
      }
      f.times -= 1;
      this.#faults = this.#faults.filter((x) => x.times > 0);
      throw new DriveError(f.code);
    }
  }
  #get(fileId: string): Entry {
    if (this.#denied.has(fileId)) throw new DriveError("access_denied");
    const entry = this.#files.get(fileId);
    if (entry === undefined) throw new DriveError("not_found");
    return entry;
  }

  async getFile(fileId: string): Promise<DriveFile> {
    this.#call("getFile", fileId);
    return this.#get(fileId).file;
  }

  async listChildren(folderId: string, pageToken: string | null): Promise<Page<DriveFile>> {
    this.#call("listChildren", folderId);
    this.#get(folderId);
    const all = [...this.#files.values()]
      .map((e) => e.file)
      .filter((f) => f.parentId === folderId && !f.trashed);
    const from = Number(pageToken ?? 0);
    const to = from + this.#pageSize;
    return { items: all.slice(from, to), next: to < all.length ? String(to) : null };
  }

  async startCursor(): Promise<string> {
    this.#call("startCursor", "");
    this.#expired = false;
    return String(this.#log.length);
  }

  async listChanges(token: string): Promise<ChangePage> {
    this.#call("listChanges", token);
    if (this.#expired) throw new DriveError("cursor_expired");
    const from = Number(token);
    const to = Math.min(from + this.#pageSize, this.#log.length);
    const items = this.#log.slice(from, to).map((fileId): Change => {
      const file = this.#denied.has(fileId) ? undefined : this.#files.get(fileId)?.file;
      return { fileId, file: file ?? null };
    });
    const last = to === this.#log.length;
    return { items, next: last ? null : String(to), cursor: last ? String(to) : null };
  }

  async export(file: DriveFile): Promise<Extract> {
    this.#call("export", file.fileId);
    const entry = this.#get(file.fileId);
    return { revision: entry.file.revision, sections: entry.sections };
  }
}
