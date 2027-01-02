import { structuredDigest } from "@generatedart/contracts";
import { extractDigest, type DriveIndex, type FileRow, type Hit } from "./index-store.ts";
import { DriveError, type DriveFile, type DriveProvider, type Extract } from "./provider.ts";
import { permits, type RightsPort } from "./rights.ts";
import { sectionText } from "./split.ts";

export interface SyncOptions {
  /** The approved folder. An index is bound to the first root it sees. */
  readonly rootId: string;
  readonly rights: RightsPort;
  readonly now: () => string;
  /** Ignore the change cursor and walk everything. */
  readonly full?: boolean;
  readonly attempts?: number;
  readonly wait?: (attempt: number) => Promise<void>;
  readonly maxBytes?: number;
}

export interface BatchCounts {
  pages: number;
  observed: number;
  fetched: number;
  unchanged: number;
  withheld: number;
  revoked: number;
  unreadable: number;
  oversized: number;
  tombstoned: number;
  suspended: number;
  aliases: number;
  rejectedShortcuts: number;
  passagesAdded: number;
  passagesRemoved: number;
}

/** Holds counts and digests only, so it can be shared. IDs and titles stay in the index. */
export interface BatchReceipt {
  readonly schema: "drive-batch/1";
  readonly provider: DriveProvider["name"];
  readonly evidenceClass: "synthetic" | "observed";
  readonly mode: "full" | "incremental";
  readonly startedAt: string;
  readonly finishedAt: string;
  /** `partial` means some folders or files could not be read. `interrupted` means run it again. */
  readonly outcome: "complete" | "partial" | "interrupted";
  readonly reason: string | null;
  readonly resumed: boolean;
  readonly counts: Readonly<BatchCounts>;
  readonly readback: { readonly checked: number; readonly failed: number };
  readonly pendingPages: number;
  readonly cursorDigest: string | null;
  readonly stateBefore: string;
  readonly stateAfter: string;
}

const MAX_DEPTH = 64;

class Interrupted extends Error {}

export async function sync(
  index: DriveIndex,
  provider: DriveProvider,
  options: SyncOptions,
): Promise<BatchReceipt> {
  const bound = index.meta("root");
  if (bound !== null && bound !== options.rootId) {
    throw new Error("index is bound to another root");
  }
  const run = new Sync(index, provider, options);
  return run.execute();
}

/** Syncs, then searches. Refuses to answer from an index that could not be brought up to date. */
export async function freshSearch(
  index: DriveIndex,
  provider: DriveProvider,
  options: SyncOptions,
  query: { text: string; purpose: string; limit?: number },
): Promise<{ hits: Hit[]; receipt: BatchReceipt }> {
  const receipt = await sync(index, provider, options);
  if (receipt.outcome === "interrupted") throw new Error("index could not be refreshed");
  const { rights } = options;
  const at = options.now();
  const limit = query.limit ?? 10;
  return { hits: index.search(query.text, { rights, purpose: query.purpose, at, limit }), receipt };
}

class Sync {
  readonly index: DriveIndex;
  readonly provider: DriveProvider;
  readonly options: SyncOptions;
  readonly counts: BatchCounts = {
    pages: 0,
    observed: 0,
    fetched: 0,
    unchanged: 0,
    withheld: 0,
    revoked: 0,
    unreadable: 0,
    oversized: 0,
    tombstoned: 0,
    suspended: 0,
    aliases: 0,
    rejectedShortcuts: 0,
    passagesAdded: 0,
    passagesRemoved: 0,
  };
  readonly readback = { checked: 0, failed: 0 };
  /** Files whose download kept failing. They are not served and are tried again next time. */
  unavailable = 0;

  constructor(index: DriveIndex, provider: DriveProvider, options: SyncOptions) {
    this.index = index;
    this.provider = provider;
    this.options = options;
  }

  async execute(): Promise<BatchReceipt> {
    const { index, options } = this;
    const startedAt = options.now();
    const stateBefore = index.stateDigest();
    // A walk that was cut short continues, whatever was asked for this time.
    const resumed = index.meta("walk") !== null;
    const full = resumed || options.full === true || index.meta("cursor") === null;
    let mode: BatchReceipt["mode"] = full ? "full" : "incremental";
    let reason: string | null = null;
    this.purgeWithdrawn();
    try {
      if (full) await this.fullWalk(resumed);
      try {
        await this.changes();
      } catch (error) {
        if (!(error instanceof DriveError) || error.code !== "cursor_expired") throw error;
        mode = "full";
        await this.fullWalk(false);
        await this.changes();
      }
      this.settle();
      await this.contents();
    } catch (error) {
      if (!(error instanceof Interrupted)) throw error;
      reason = error.message;
    }
    const cursor = index.meta("cursor");
    const gap =
      index.meta("complete") !== "yes"
        ? "some_folders_unreadable"
        : this.unavailable > 0
          ? "some_files_unavailable"
          : null;
    return {
      schema: "drive-batch/1",
      provider: this.provider.name,
      evidenceClass: this.provider.name === "synthetic" ? "synthetic" : "observed",
      mode,
      startedAt,
      finishedAt: options.now(),
      outcome: reason !== null ? "interrupted" : gap === null ? "complete" : "partial",
      reason: reason ?? gap,
      resumed,
      counts: this.counts,
      readback: this.readback,
      pendingPages: index.pendingPages(),
      cursorDigest: cursor === null ? null : structuredDigest("drive-cursor/1", cursor),
      stateBefore,
      stateAfter: index.stateDigest(),
    };
  }

  /** Stored text without a current grant goes first, whatever happens to the network later. */
  purgeWithdrawn(): void {
    const { index, options } = this;
    index.transaction(() => {
      for (const f of index.files()) {
        if (f.content !== "indexed") continue;
        if (index.isRevoked(f.fileId, f.contentDigest)) {
          index.setContent(f.fileId, "revoked", "revoked", f.revision);
        } else if (!permits(options.rights, f.fileId, "index", options.now(), f.revision)) {
          index.setContent(f.fileId, "withheld", "not_eligible_for_index", f.revision);
        }
      }
    });
  }

  /** Retries what may pass by itself. Everything else goes to the caller. */
  async call<T>(body: () => Promise<T>): Promise<T> {
    const attempts = this.options.attempts ?? 3;
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await body();
      } catch (error) {
        if (!(error instanceof DriveError) || !error.retryable) throw error;
        if (attempt >= attempts) throw new Interrupted(error.code);
        await this.options.wait?.(attempt);
      }
    }
  }

  async fullWalk(resumed: boolean): Promise<void> {
    const { index, options } = this;
    if (!resumed) {
      // The cursor is taken first, so changes made during the walk are replayed after it.
      let cursor: string;
      try {
        cursor = await this.call(() => this.provider.startCursor());
      } catch (error) {
        if (!(error instanceof DriveError)) throw error;
        throw new Interrupted(`feed_${error.code}`);
      }
      let root: DriveFile;
      try {
        root = await this.call(() => this.provider.getFile(options.rootId));
        if (root.kind !== "folder" || root.trashed) throw new DriveError("not_found");
      } catch (error) {
        if (!(error instanceof DriveError)) throw error;
        // Without the root nothing can be confirmed, so nothing is served.
        index.transaction(() => {
          index.setMeta("root", options.rootId);
          index.setMeta("complete", "no");
          index.setMeta("cursor", null);
          for (const f of index.files()) {
            if (index.suspend(f.fileId, error.code)) this.counts.suspended += 1;
          }
        });
        throw new Interrupted(`root_${error.code}`);
      }
      index.transaction(() => {
        const generation = Number(index.meta("generation") ?? "0") + 1;
        index.setMeta("root", options.rootId);
        index.setMeta("generation", String(generation));
        index.setMeta("walk", cursor);
        index.setMeta("complete", "yes");
        index.clearQueue();
        index.observe(root, null, generation);
        index.enqueue(root.fileId, null);
      });
    }
    await this.drain(true);
    index.transaction(() => {
      const generation = Number(index.meta("generation"));
      const complete = index.meta("complete") === "yes";
      for (const f of index.files()) {
        if (f.presence === "tombstoned" || f.generation === generation) continue;
        // Absence means something only when the whole tree was read.
        if (complete) this.tombstone(f.fileId, "left_approved_tree");
        else if (index.suspend(f.fileId, "not_confirmed")) this.counts.suspended += 1;
      }
      index.setMeta("cursor", index.meta("walk"));
      index.setMeta("walk", null);
    });
  }

  tombstone(fileId: string, reason: string): void {
    if (this.index.tombstone(fileId, reason)) this.counts.tombstoned += 1;
  }

  /** One page, its records and the next page token are committed together. */
  async drain(full: boolean): Promise<void> {
    const { index } = this;
    const seen = new Set<string>();
    for (let page = index.nextPage(); page !== null; page = index.nextPage()) {
      const { folderId, pageToken } = page;
      const key = JSON.stringify([folderId, pageToken]);
      if (seen.has(key) || seen.size >= 10_000)
        throw new Interrupted("folder_pagination_unconfirmed");
      seen.add(key);
      try {
        const got = await this.call(() => this.provider.listChildren(folderId, pageToken));
        index.transaction(() => {
          this.counts.pages += 1;
          for (const f of got.items) {
            // A provider that returns something from elsewhere is not believed.
            if (f.parentId === folderId && !f.trashed) this.admit(f, folderId, full);
          }
          index.dequeue(folderId, pageToken);
          if (got.next !== null) index.enqueue(folderId, got.next);
        });
      } catch (error) {
        if (!(error instanceof DriveError)) throw error;
        index.transaction(() => {
          index.setMeta("complete", "no");
          if (index.suspend(folderId, error.code)) this.counts.suspended += 1;
          index.dequeue(folderId, pageToken);
        });
      }
    }
  }

  admit(f: DriveFile, parentId: string, full: boolean): void {
    const { index } = this;
    const generation = Number(index.meta("generation"));
    const known = index.file(f.fileId);
    const walked = full ? known?.generation === generation : known?.presence === "present";
    index.observe(f, parentId, generation);
    this.counts.observed += 1;
    if (f.kind === "folder" && !walked) index.enqueue(f.fileId, null);
  }

  async changes(): Promise<void> {
    const { index } = this;
    const seen = new Set<string>();
    for (let token = index.meta("cursor"); token !== null;) {
      const from = token;
      if (seen.has(from) || seen.size >= 10_000)
        throw new Interrupted("change_pagination_unconfirmed");
      seen.add(from);
      let page;
      try {
        page = await this.call(() => this.provider.listChanges(from));
      } catch (error) {
        if (error instanceof DriveError && error.code !== "cursor_expired") {
          throw new Interrupted(error.code);
        }
        throw error;
      }
      // Only the latest state of a file counts when a page names it more than once.
      const items = [...new Map(page.items.map((i) => [i.fileId, i])).values()];
      const placed: { file: DriveFile; chain: DriveFile[] | null }[] = [];
      for (const { file } of items) {
        if (file !== null && !file.trashed && file.fileId !== index.meta("root")) {
          placed.push({ file, chain: await this.chain(file) });
        }
      }
      const { next, cursor } = page;
      index.transaction(() => {
        for (const { fileId, file } of items) {
          if (file === null || file.trashed) this.tombstone(fileId, "removed_or_access_lost");
        }
        for (const { file, chain } of placed) {
          if (chain === null) this.tombstone(file.fileId, "left_approved_tree");
          else {
            for (const f of [...chain, file]) this.admit(f, f.parentId ?? "", false);
          }
        }
        // A later page may fail, so the contents of a folder that left go with it.
        for (const id of index.unreachable()) this.tombstone(id, "left_approved_tree");
        index.setMeta("cursor", next ?? cursor);
      });
      token = next;
    }
    await this.drain(false);
  }

  /**
   * Folders between a changed file and the known tree, outermost first. Null means outside. An
   * unknown parent is asked about, never assumed to be inside.
   */
  async chain(file: DriveFile): Promise<DriveFile[] | null> {
    const out: DriveFile[] = [];
    let parent = file.parentId;
    for (let depth = 0; depth < MAX_DEPTH; depth += 1) {
      if (parent === null) return null;
      if (this.index.file(parent)?.presence === "present") return out;
      const id = parent;
      try {
        const folder = await this.call(() => this.provider.getFile(id));
        if (folder.trashed || folder.kind !== "folder") return null;
        out.unshift(folder);
        parent = folder.parentId;
      } catch (error) {
        if (error instanceof DriveError) return null;
        throw error;
      }
    }
    return null;
  }

  /** Applies what follows from the finished tree: lost folders and shortcut targets. */
  settle(): void {
    const { index } = this;
    index.transaction(() => {
      for (const id of index.unreachable()) this.tombstone(id, "left_approved_tree");
      if (index.file(index.meta("root") ?? "")?.presence !== "present") {
        // The approved folder itself is gone. Only a full walk can bring anything back.
        index.setMeta("complete", "no");
        index.setMeta("cursor", null);
      }
      for (const f of index.files()) {
        if (f.presence !== "present" || f.kind !== "shortcut") continue;
        const target = f.target === null ? null : index.file(f.target);
        // The target is judged by what the walk already saw. It is never fetched to find out.
        if (target?.presence === "present") {
          index.setContent(f.fileId, "alias", "target_in_tree");
          this.counts.aliases += 1;
        } else {
          index.setContent(f.fileId, "rejected", "shortcut_target_outside_tree");
          this.counts.rejectedShortcuts += 1;
        }
      }
    });
  }

  async contents(): Promise<void> {
    const { index } = this;
    for (const f of index.files()) {
      if (f.presence !== "present") continue;
      if (f.kind !== "document" && f.kind !== "spreadsheet" && f.kind !== "pdf") continue;
      await this.content(f);
    }
  }

  drop(f: FileRow, state: "withheld" | "revoked" | "oversized", reason: string): void {
    this.counts[state] += 1;
    if (f.content === state && f.reason === reason && f.indexedRevision === f.revision) return;
    this.index.transaction(() => {
      this.index.setContent(f.fileId, state, reason, f.revision);
    });
  }

  async content(f: FileRow): Promise<void> {
    const { index, options } = this;
    const eligible = (): boolean =>
      permits(options.rights, f.fileId, "index", options.now(), f.revision);
    if (index.isRevoked(f.fileId, f.contentDigest)) {
      this.drop(f, "revoked", "revoked");
      return;
    }
    // Rights come before bytes. A file without them is never requested.
    if (!eligible()) {
      this.drop(f, "withheld", "not_eligible_for_index");
      return;
    }
    if (f.content === "indexed" && f.indexedRevision === f.revision) {
      this.counts.unchanged += 1;
      return;
    }
    const refused = f.content === "revoked" || f.content === "oversized";
    if (refused && f.indexedRevision === f.revision) {
      this.counts[f.content] += 1;
      return;
    }
    let extract: Extract;
    try {
      extract = await this.call(() =>
        this.provider.export({ ...f, trashed: false, shortcutTarget: null }),
      );
    } catch (error) {
      // One file that keeps failing must not hold up the rest. A rate limit concerns them all.
      const stuck = error instanceof Interrupted && error.message === "unavailable";
      if (stuck) this.unavailable += 1;
      else if (!(error instanceof DriveError)) throw error;
      const code = error instanceof DriveError ? error.code : "unavailable";
      index.transaction(() => {
        index.setContent(f.fileId, "unreadable", code);
      });
      this.counts.unreadable += 1;
      return;
    }
    if (extract.revision !== f.revision) {
      // The listing and rights check approved f.revision, not whatever was newest at export.
      this.unavailable += 1;
      this.counts.unreadable += 1;
      index.transaction(() => {
        index.setContent(f.fileId, "unreadable", "export_revision_changed");
      });
      return;
    }
    this.counts.fetched += 1;
    const bytes = extract.sections.reduce((n, s) => n + Buffer.byteLength(sectionText(s)), 0);
    if (bytes > (options.maxBytes ?? 4 * 1024 * 1024)) {
      this.drop(f, "oversized", "over_size_limit");
      return;
    }
    if (index.isRevoked(f.fileId, extractDigest(extract))) {
      this.drop(f, "revoked", "identical_to_revoked");
      return;
    }
    // Permission can end while a download runs.
    if (!eligible()) {
      this.drop(f, "withheld", "not_eligible_for_index");
      return;
    }
    const stored = index.transaction(() => index.store(f.fileId, extract));
    this.counts.passagesAdded += stored.added;
    this.counts.passagesRemoved += stored.removed;
    this.readback.checked += 1;
    if (!index.readback(f.fileId, extract)) {
      this.readback.failed += 1;
      index.transaction(() => {
        index.setContent(f.fileId, "unreadable", "readback_failed");
      });
    }
  }
}
