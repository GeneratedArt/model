import { canonicalize, type Sha256 } from "@generatedart/contracts";
import {
  parseDescriptor,
  type Clock,
  type OperationDescriptor,
} from "../../core/contracts/index.ts";
import { type ManifestEntry, OperationManifest } from "../../core/operations/index.ts";
import type { ActivityReceipt } from "../audit/index.ts";

const DIGEST = /^sha256:[0-9a-f]{64}$/;

export type DispatchOrigin =
  | { readonly state: "verified"; readonly entry: ManifestEntry }
  | { readonly state: "mismatch" | "unknown_operation" | "disabled_operation" };

/** Resolve an execution from the manifest the dispatcher will actually use. */
export function verifyDispatch(
  manifest: OperationManifest,
  approvedDigest: Sha256,
  claimed: OperationDescriptor,
): DispatchOrigin {
  if (manifest.digest !== approvedDigest) return { state: "mismatch" };
  const entry = manifest.list().find(({ descriptor }) => descriptor.id === claimed.id);
  if (entry === undefined) return { state: "unknown_operation" };
  try {
    if (canonicalize(entry.descriptor) !== canonicalize(claimed) || claimed.transport === "local")
      return { state: "mismatch" };
  } catch {
    return { state: "mismatch" };
  }
  return entry.descriptor.disabledReason === null
    ? { state: "verified", entry }
    : { state: "disabled_operation" };
}

export type ReceiptOrigin =
  "verified_provider" | "verified_local" | "legacy" | "missing_archive" | "mismatch";
export type ReceiptIdentity = Pick<ActivityReceipt, "schema" | "operationId"> & {
  readonly operationVersion?: number;
  readonly manifestDigest?: Sha256 | null;
};

export interface OriginArchive {
  /** Read an independently maintained snapshot from private storage by immutable digest. */
  load(digest: Sha256): readonly ManifestEntry[] | null;
}

/** Verify already chain-validated records against their own reviewed snapshots. */
export class ReceiptOrigins {
  readonly #archives: OriginArchive;
  readonly #clock: Pick<Clock, "now">;
  readonly #local = new Map<string, number>();
  readonly #cache = new Map<
    Sha256,
    { readonly until: number; readonly versions: ReadonlyMap<string, number> }
  >();
  readonly #ttl: number;
  readonly #capacity: number;

  constructor(
    archives: OriginArchive,
    clock: Pick<Clock, "now">,
    options: {
      readonly local?: readonly OperationDescriptor[];
      readonly ttlMs?: number;
      readonly capacity?: number;
    } = {},
  ) {
    this.#archives = archives;
    this.#clock = clock;
    this.#ttl = options.ttlMs ?? 60_000;
    this.#capacity = options.capacity ?? 8;
    if (
      !Number.isSafeInteger(this.#ttl) ||
      this.#ttl < 1 ||
      this.#ttl > 3_600_000 ||
      !Number.isSafeInteger(this.#capacity) ||
      this.#capacity < 1 ||
      this.#capacity > 64
    )
      throw new TypeError("invalid origin cache limits");
    for (const candidate of options.local ?? []) {
      const { id, version, transport, disabledReason } = parseDescriptor(candidate);
      if (transport !== "local" || disabledReason !== null || this.#local.has(id))
        throw new TypeError("invalid local origin catalogue");
      this.#local.set(id, version);
    }
  }

  verify({
    schema,
    operationId,
    operationVersion,
    manifestDigest,
  }: ReceiptIdentity): ReceiptOrigin {
    if (schema === "activity-receipt/1") return "legacy";
    if (
      (schema as unknown) !== "activity-receipt/2" ||
      operationVersion === undefined ||
      !Number.isSafeInteger(operationVersion) ||
      operationVersion < 1
    )
      return "mismatch";
    if (manifestDigest === null)
      return this.#local.get(operationId) === operationVersion ? "verified_local" : "mismatch";
    if (manifestDigest === undefined || !DIGEST.test(manifestDigest)) return "mismatch";
    const versions = this.#versions(manifestDigest);
    if (typeof versions === "string") return versions;
    return versions.get(operationId) === operationVersion ? "verified_provider" : "mismatch";
  }

  #versions(digest: Sha256): ReadonlyMap<string, number> | "missing_archive" | "mismatch" {
    const now = this.#clock.now();
    const saved = this.#cache.get(digest);
    if (saved !== undefined && saved.until > now) return saved.versions;
    this.#cache.delete(digest);
    try {
      const entries = this.#archives.load(digest);
      if (entries === null) return "missing_archive";
      if (entries.length > 1000) return "mismatch";
      const manifest = new OperationManifest(entries);
      if (manifest.digest !== digest) return "mismatch";
      const versions = new Map(
        manifest
          .list()
          .flatMap(({ descriptor }) =>
            descriptor.transport === "local" ? [] : [[descriptor.id, descriptor.version] as const],
          ),
      );
      const first = this.#cache.keys().next().value;
      if (this.#cache.size >= this.#capacity && first !== undefined) this.#cache.delete(first);
      this.#cache.set(digest, { until: now + this.#ttl, versions });
      return versions;
    } catch {
      return "mismatch";
    }
  }
}
