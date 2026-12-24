import { ContractError } from "./errors.ts";
import { type EvidenceRecord, isPlainObject, SCHEMA_VERSION, validateRecord } from "./validate.ts";

/** Takes an unsealed or sealed record of version `from` to a valid value of version `from + 1`. */
export interface Migration {
  readonly schema: string;
  readonly from: number;
  readonly migrate: (value: Record<string, unknown>) => Record<string, unknown>;
}

/** Version 1 is the first version, so nothing is registered yet. */
export const MIGRATIONS: readonly Migration[] = [];

/**
 * Brings a record to the current version one explicit step at a time. A current record is
 * returned with its identity unchanged. Newer versions and missing steps fail closed.
 */
export function migrateRecord(
  value: unknown,
  migrations: readonly Migration[] = MIGRATIONS,
): EvidenceRecord {
  if (!isPlainObject(value)) throw new ContractError("schema_violation", "record is not an object");
  let current = value;
  for (;;) {
    const version = current["schemaVersion"];
    if (version === SCHEMA_VERSION) return validateRecord(current);
    if (typeof version !== "number" || !Number.isInteger(version) || version > SCHEMA_VERSION) {
      throw new ContractError("unsupported_version", "version cannot be read", "/schemaVersion");
    }
    const step = migrations.find((m) => m.schema === current["schema"] && m.from === version);
    if (step === undefined) {
      throw new ContractError(
        "unsupported_version",
        "no migration is registered",
        "/schemaVersion",
      );
    }
    const next = step.migrate(structuredClone(current));
    if (next["schemaVersion"] !== version + 1) {
      throw new ContractError(
        "unsupported_version",
        "migration skipped a version",
        "/schemaVersion",
      );
    }
    if (next["schema"] !== current["schema"] || next["id"] !== current["id"]) {
      throw new ContractError("semantic_violation", "migration changed the record's identity");
    }
    current = next;
  }
}
