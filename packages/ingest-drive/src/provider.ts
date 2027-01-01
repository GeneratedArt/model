/** Read-only by construction: the interface has no method that could change Drive. */
export type DriveErrorCode =
  | "access_denied"
  | "not_found"
  | "rate_limited"
  | "unavailable"
  | "cursor_expired"
  | "unexpected_response";

export class DriveError extends Error {
  readonly code: DriveErrorCode;
  constructor(code: DriveErrorCode) {
    super(`drive provider: ${code}`);
    this.name = "DriveError";
    this.code = code;
  }
  get retryable(): boolean {
    return this.code === "rate_limited" || this.code === "unavailable";
  }
}

export type FileKind = "folder" | "document" | "spreadsheet" | "pdf" | "shortcut" | "other";

export interface DriveFile {
  readonly fileId: string;
  readonly title: string;
  readonly kind: FileKind;
  readonly parentId: string | null;
  readonly modifiedAt: string;
  readonly revision: string;
  readonly trashed: boolean;
  readonly shortcutTarget: string | null;
}

/** One document tab, or one block of a sheet starting at row 1 and column A. */
export type Section =
  | { readonly kind: "text"; readonly tab: string | null; readonly text: string }
  | {
      readonly kind: "table";
      readonly tab: string;
      readonly rows: readonly (readonly string[])[];
    };

export interface Extract {
  readonly revision: string;
  readonly sections: readonly Section[];
}

export interface Page<T> {
  readonly items: readonly T[];
  readonly next: string | null;
}

export interface Change {
  readonly fileId: string;
  /** Null when the file was deleted or this reader lost access. */
  readonly file: DriveFile | null;
}

export interface ChangePage {
  readonly items: readonly Change[];
  readonly next: string | null;
  /** Where the next sync starts. Present on the last page only. */
  readonly cursor: string | null;
}

export interface DriveProvider {
  readonly name: "drive" | "synthetic";
  getFile(fileId: string): Promise<DriveFile>;
  listChildren(folderId: string, pageToken: string | null): Promise<Page<DriveFile>>;
  startCursor(): Promise<string>;
  listChanges(token: string): Promise<ChangePage>;
  export(file: DriveFile): Promise<Extract>;
}
