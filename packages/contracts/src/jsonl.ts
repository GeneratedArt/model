import { canonicalize, decodeUtf8 } from "./canonical.ts";
import { ContractError } from "./errors.ts";
import { type EvidenceRecord, validateRecord } from "./validate.ts";

export const MAX_RECORD_BYTES = 1024 * 1024;

/**
 * Parses one stored record. The input must be byte-identical to its canonical form, which
 * also rejects duplicate keys, byte-order marks, and numbers that lose precision.
 */
export function parseRecord(input: string | Uint8Array): EvidenceRecord {
  const size = typeof input === "string" ? Buffer.byteLength(input) : input.byteLength;
  if (size > MAX_RECORD_BYTES) throw new ContractError("too_large", "record exceeds 1 MiB");
  const text = typeof input === "string" ? input : decodeUtf8(input);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // The engine's message quotes the input, so it is not passed on.
    throw new ContractError("invalid_json", "record is not valid JSON");
  }
  if (canonicalize(value) !== text) {
    throw new ContractError("not_canonical", "record bytes are not in canonical form");
  }
  return validateRecord(value);
}

export function serializeRecord(record: EvidenceRecord): string {
  return canonicalize(validateRecord(record));
}

export class JsonlError extends Error {
  override readonly name = "JsonlError";
  readonly line: number;
  readonly error: ContractError;

  constructor(line: number, error: ContractError) {
    super(`line ${line}: ${error.message}`);
    this.line = line;
    this.error = error;
  }
}

/** All or nothing. A truncated final line is an error, not a shorter file. */
export function parseJsonl(input: string | Uint8Array): EvidenceRecord[] {
  let text: string;
  try {
    text = typeof input === "string" ? input : decodeUtf8(input);
  } catch (error) {
    if (error instanceof ContractError) throw new JsonlError(1, error);
    throw error;
  }
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines.pop() !== "") {
    throw new JsonlError(
      lines.length + 1,
      new ContractError("invalid_json", "final line is not terminated"),
    );
  }
  const seen = new Set<string>();
  return lines.map((line, index) => {
    try {
      const record = parseRecord(line);
      if (seen.has(record.digest)) {
        throw new ContractError("duplicate_record", "record appears twice");
      }
      seen.add(record.digest);
      return record;
    } catch (error) {
      if (error instanceof ContractError) throw new JsonlError(index + 1, error);
      throw error;
    }
  });
}

export function serializeJsonl(records: Iterable<EvidenceRecord>): string {
  return Array.from(records, (record) => `${serializeRecord(record)}\n`).join("");
}
