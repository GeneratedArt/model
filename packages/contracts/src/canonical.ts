import { createHash } from "node:crypto";
import { ContractError } from "./errors.ts";
import type { Sha256 } from "./generated/records.ts";

const MAX_DEPTH = 64;

function write(value: unknown, path: string, depth: number): string {
  if (depth > MAX_DEPTH) throw new ContractError("not_serializable", "nesting is too deep", path);
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string") {
    if (!value.isWellFormed()) {
      throw new ContractError("not_serializable", "string contains a lone surrogate", path);
    }
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new ContractError("not_serializable", "number is not finite", path);
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    // Array.from visits holes, which then fail as undefined rather than becoming null.
    return `[${Array.from(value, (item: unknown, i) => write(item, `${path}/${i}`, depth + 1)).join(",")}]`;
  }
  if (typeof value === "object") {
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new ContractError("not_serializable", "only plain objects are serializable", path);
    }
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries
      .map(([key, item]) => {
        const at = `${path}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;
        return `${write(key, at, depth + 1)}:${write(item, at, depth + 1)}`;
      })
      .join(",")}}`;
  }
  throw new ContractError("not_serializable", `${typeof value} has no JSON form`, path);
}

/**
 * RFC 8785 (JSON Canonicalization Scheme): keys sorted by UTF-16 code unit, no whitespace,
 * ECMAScript number and string forms. Strings are not Unicode-normalized.
 * Values JSON would silently drop or coerce are errors.
 */
export function canonicalize(value: unknown): string {
  return write(value, "", 0);
}

export function sha256(data: string | Uint8Array): Sha256 {
  return `sha256:${createHash("sha256").update(data).digest("hex")}`;
}

/**
 * Digest of a structured value. The domain prevents a digest made for one kind of value
 * from being replayed as another.
 */
export function structuredDigest(domain: string, value: unknown): Sha256 {
  if (!/^[A-Za-z0-9./-]+$/.test(domain)) {
    throw new ContractError("not_serializable", "digest domain has unsupported characters");
  }
  return sha256(`generatedart:${domain}\n${canonicalize(value)}`);
}

export function decodeUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new ContractError("invalid_utf8", "bytes are not valid UTF-8");
  }
}
