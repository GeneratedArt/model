import { parseDescriptor, type OperationDescriptor } from "../../core/contracts/index.ts";

/** `cloudflare/api-schemas` commit that the entries were read against, on 2026-12-24. */
export const API_SCHEMA_REVISION = "194ec6f335455631b89ae8d33a1ceb991831076b";

/**
 * How well the permission of an operation is known. `documented` means the schema names a read
 * group. `conflict` means two sources disagree. `absent` means the schema has no entry.
 * Nothing here was tried against an account.
 */
export type PermissionEvidence = "documented" | "conflict" | "absent";

export interface SignalOperation {
  readonly descriptor: OperationDescriptor;
  readonly permission: PermissionEvidence;
  readonly note: string;
}

type Fields = Pick<
  OperationDescriptor,
  "id" | "transport" | "method" | "path" | "scope" | "targetKind" | "permissionCandidates"
> &
  Partial<Pick<OperationDescriptor, "dataClass" | "pagination" | "entitlement">>;

/** Every signal operation is a read and starts disabled. A live check has to turn it on. */
export function signalOperation(
  fields: Fields,
  permission: PermissionEvidence,
  note: string,
): SignalOperation {
  const reason = {
    documented: "no live check of the permission yet",
    conflict: "sources disagree about the permission",
    absent: "the provider schema does not name a permission",
  }[permission];
  const descriptor = parseDescriptor({
    version: 1,
    risk: "READ",
    dataClass: "metadata",
    pagination: { mode: "single", maxPageSize: null },
    entitlement: null,
    sourceRevision: API_SCHEMA_REVISION,
    disabledReason: reason,
    ...fields,
  });
  return { descriptor, permission, note };
}
