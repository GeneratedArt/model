import type { PrivateFulfilment } from "./registry.ts";

/** One row of the product's `physical_editions` table at website revision 363e142. */
export interface RequestRow {
  edition_id: string;
  dongle_serial: string | null;
  print_spec_json: string | null;
  shipped_to: string | null;
  status: string;
}

/** Splits a request into what a certificate may use and what stays private. */
export function splitRequest(row: RequestRow, certificateId: string) {
  let spec: unknown = null;
  try {
    spec = row.print_spec_json === null ? null : JSON.parse(row.print_spec_json);
  } catch {
    // An unreadable specification is a missing one.
  }
  const fulfilment: PrivateFulfilment | null =
    row.shipped_to === null
      ? null
      : {
          certificateId,
          editionId: row.edition_id,
          address: row.shipped_to,
          claimedSerial: row.dongle_serial,
        };
  return {
    editionId: row.edition_id,
    printSpec: spec,
    fulfilment,
    /** What the row cannot supply, so a certificate cannot be made from it alone. */
    missing: [
      "approved_master",
      "color_profile",
      "crop",
      "print_permission",
      "certificate_version",
      "replacement_history",
      ...(spec === null ? ["print_spec"] : []),
    ],
  };
}
