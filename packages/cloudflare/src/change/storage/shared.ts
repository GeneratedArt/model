import { isPlainObject } from "@generatedart/contracts";
import { ConnectorError, type ResourceRef } from "../../core/contracts/index.ts";

export type Row = Readonly<Record<string, unknown>>;

export const conflict = (what: string) => new ConnectorError("conflict", what);

export const row = (value: unknown): Row => {
  if (isPlainObject(value)) return value;
  throw new ConnectorError("malformed_response", "a storage answer is not an object");
};

export const rows = (value: unknown): Row[] => {
  if (Array.isArray(value)) return value.map(row);
  throw new ConnectorError("malformed_response", "a storage answer is not a list");
};

export const accountOf = (target: ResourceRef): ResourceRef => ({
  ...target,
  kind: "account",
  alias: target.scopeAlias,
});

export const DAY = 86_400;
