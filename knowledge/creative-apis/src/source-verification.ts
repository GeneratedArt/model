import { sha256, sliceLines, structuredDigest } from "../../../packages/contracts/src/index.ts";
import { retrieveApis, type ApiRecord, type Review } from "./api.ts";

import { API_SOURCE_PINS, type ApiSourcePin } from "./source-pins.ts";

export function verifyApiSource(
  record: ApiRecord,
  read: (source: ApiSourcePin) => Uint8Array | null,
) {
  const pin = Object.hasOwn(API_SOURCE_PINS, record.id) ? API_SOURCE_PINS[record.id] : undefined;
  if (
    pin === undefined ||
    record.source.release === undefined ||
    structuredDigest("api-source-pin/1", record.source.release) !==
      structuredDigest("api-source-pin/1", pin) ||
    pin.profile !== record.profile ||
    pin.version !== record.profileVersion
  )
    return null;
  let bytes: Uint8Array | null;
  try {
    bytes = read(pin);
  } catch {
    return null;
  }
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.byteLength < 1 ||
    bytes.byteLength > 2_097_152 ||
    sha256(bytes) !== pin.digest
  )
    return null;
  return {
    ...pin,
    spanDigest: sha256(sliceLines(bytes, pin.start, pin.end)),
    url: `https://github.com/${pin.repository}/blob/${pin.revision}/${pin.path}#L${pin.start}-L${pin.end}`,
  };
}

/** A checked API still needs exact review. Source bytes alone cannot issue a reference. */
export function retrieveVerifiedApi(
  query: Parameters<typeof retrieveApis>[0],
  review: readonly Review[],
  read: Parameters<typeof verifyApiSource>[1],
) {
  const result = retrieveApis(query, review);
  if (result.status === "withheld") return result;
  const source = verifyApiSource(result.record, read);
  if (source === null) return { status: "withheld" as const, reason: "release_source_unverified" };
  return { ...result, confidence: "reviewed-source-match" as const, source };
}
