/** A failed read is a result of its own. It never becomes an empty list. */
export type Unavailable = "access_denied" | "missing" | "not_attempted" | "interrupted";

export interface ObservedFile {
  readonly fileId: string;
  readonly title: string;
  readonly kind: "document" | "spreadsheet" | "folder" | "pdf" | "other";
  /** Folder IDs from the approved root down to the parent. */
  readonly ancestry: readonly string[];
  readonly modifiedAt: string;
  readonly revision: string | null;
  /** Digest of an export, when one was read. */
  readonly digest: string | null;
}

export interface Listing {
  readonly rootId: string;
  readonly observedAt: string;
  /** False when any page or folder could not be read. Absence then proves nothing. */
  readonly complete: boolean;
  readonly files: readonly ObservedFile[];
  readonly inaccessible: readonly { readonly fileId: string; readonly reason: Unavailable }[];
}

export type RangeRead =
  | {
      readonly state: "read";
      readonly fileId: string;
      readonly revision: string;
      /** One entry per row of the range, blank rows included. */
      readonly cells: readonly (string | null)[];
    }
  | { readonly state: Unavailable };

export interface RangeInput {
  readonly name: string;
  readonly tab: string;
  /** A single-column A1 range, such as `B6:B179`. */
  readonly range: string;
  /** The historical count being checked, not a target. */
  readonly expected: number;
  readonly read: RangeRead;
}

export type RegisterRead =
  | {
      readonly state: "read";
      readonly fileId: string;
      readonly revision: string;
      readonly entries: readonly {
        readonly historicalId: string;
        readonly fileId: string | null;
        readonly supersededBy: string | null;
      }[];
    }
  | { readonly state: Unavailable };

export interface SeriesInput {
  readonly name: string;
  readonly read:
    | { readonly state: "read"; readonly ids: readonly string[]; readonly source?: SeriesSource }
    | { readonly state: Unavailable };
}

export interface SeriesSource {
  readonly fileId: string;
  readonly revision: string;
  readonly tab: string;
  readonly range: string | null;
}

export const FACETS = ["verified", "rightsQualified", "indexed", "evaluated", "approved"] as const;
export type Facet = (typeof FACETS)[number];

/** Somebody's recorded statement about one version of one record. */
export interface Attestation {
  readonly recordId: string;
  readonly facet: Facet;
  readonly value: "yes" | "no";
  readonly version: string;
  readonly principal: string;
  readonly evidenceDigest: string;
  readonly at: string;
}

export interface InventoryInput {
  readonly listing: Listing;
  readonly expectedFiles: Readonly<Record<"document" | "spreadsheet", number>>;
  readonly ranges: readonly RangeInput[];
  readonly register: RegisterRead;
  /** Numbered research items as each source lists them. Sources are compared, never merged. */
  readonly series: {
    readonly prefix: string;
    readonly first: number;
    readonly last: number;
    readonly sources: readonly SeriesInput[];
  };
  readonly attestations: readonly Attestation[];
}

export type Disposition = "accepted" | "duplicate" | "pending" | "superseded" | "excluded";
export type FacetState = "yes" | "no" | "unknown" | "stale";

export interface InventoryRecord {
  readonly id: string;
  readonly kind: "file" | "row";
  readonly title: string;
  readonly provenance: {
    readonly fileId: string;
    readonly revision: string | null;
    readonly tab: string | null;
    readonly cell: string | null;
    readonly ancestry: readonly string[];
    readonly modifiedAt: string | null;
    readonly observedAt: string;
  };
  /** What an attestation about this record must name. */
  readonly version: string;
  readonly disposition: Disposition;
  readonly reason: string;
  readonly related: string | null;
  readonly historicalIds: readonly string[];
  readonly formerTitles: readonly string[];
  readonly access: "readable" | "unreadable" | "gone";
  readonly states: { readonly discovered: "yes" } & Readonly<Record<Facet, FacetState>>;
}

export interface CountCheck {
  readonly name: string;
  readonly expected: number;
  readonly result: "matched" | "mismatched" | "not_verified";
  readonly reason: string;
  readonly observed: {
    readonly rows: number;
    readonly filled: number;
    readonly blank: number;
    readonly distinct: number;
  } | null;
}

export interface SeriesCheck {
  readonly name: string;
  readonly result: "matched" | "mismatched" | "not_verified";
  readonly reason: string;
  readonly missing: readonly string[];
  readonly unexpected: readonly string[];
  readonly repeated: readonly string[];
  /** Spellings folded into the canonical form, such as `ci-7`. */
  readonly aliases: readonly { readonly from: string; readonly to: string }[];
  readonly source?: SeriesSource;
}

export interface Unresolved {
  readonly code: string;
  readonly subject: string;
  readonly detail: string;
}

export interface Inventory {
  readonly schema: "inventory/1";
  readonly observedAt: string;
  readonly register: "LOCATED" | "PENDING_REGISTER_LOOKUP";
  readonly registerSource?: { readonly fileId: string; readonly revision: string };
  readonly records: readonly InventoryRecord[];
  readonly counts: readonly CountCheck[];
  readonly series: readonly SeriesCheck[];
  readonly unresolved: readonly Unresolved[];
}

export interface Changes {
  readonly added: readonly string[];
  readonly changed: readonly string[];
  readonly unchanged: number;
}
