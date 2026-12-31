import { canonicalize, isPlainObject } from "@generatedart/contracts";
import type { HttpRequest } from "../../core/contracts/index.ts";
import type { Confinement, ManifestEntry, OperationManifest } from "../../core/operations/index.ts";

/**
 * What a read sends beyond its address, compared with the reviewed operation. Nobody approves a
 * read, so nothing else would notice another query in its body or a filter that widens it.
 * Null means that it fits.
 */
export function readProblem(
  manifest: OperationManifest,
  entry: ManifestEntry,
  query: string,
  { headers, body }: Pick<HttpRequest, "headers" | "body">,
): string | null {
  const params = new URLSearchParams(query);
  const properties = (entry.query["properties"] ?? {}) as Record<string, { type?: unknown }>;
  const paging = [entry.paging?.parameter, entry.paging?.sizeParameter];
  const given = new Map<string, unknown>();
  // In one spelling only, so that the provider reads what was read here.
  if (params.toString().replaceAll("+", "%20") !== query) return "query_differs";
  for (const [name, value] of params) {
    if (given.has(name)) return "query_differs";
    const type = properties[name]?.type;
    const isNumber = (type === "integer" || type === "number") && String(Number(value)) === value;
    const isBoolean = type === "boolean" && (value === "true" || value === "false");
    given.set(name, isNumber ? Number(value) : isBoolean ? value === "true" : value);
  }
  for (const name of paging) {
    if (name === undefined || name === null || !given.has(name)) continue;
    const value = given.get(name);
    if (typeof value !== "string") return "query_differs";
    if (name === entry.paging?.sizeParameter || name === "page") {
      const n = Number(value);
      const minimum = name === "page" ? 1 : (entry.paging?.minPageSize ?? 1);
      const maximum =
        name === "page"
          ? 1000
          : (entry.descriptor.pagination.maxPageSize ?? Math.max(100, minimum));
      if (!/^[1-9][0-9]{0,8}$/.test(value) || n < minimum || n > maximum) return "query_differs";
    } else if (value.length < 1 || value.length > 6144 || /\p{Cc}/u.test(value)) {
      return "query_differs";
    }
    given.delete(name);
  }
  try {
    manifest.checkQuery(entry.descriptor.id, Object.fromEntries(given));
  } catch {
    return "query_differs";
  }
  const type = Object.entries(headers).find(([name]) => name.toLowerCase() === "content-type");
  const { body: allowed } = entry;
  if (type?.[1] !== allowed?.contentType) return "content_type_differs";
  if (allowed === null) return body === null ? null : "body_not_expected";
  const content = plain(body);
  if (content === null) return "body_differs";
  const { fixed, fields } = allowed;
  const always = Object.entries(fixed ?? {});
  const isRight =
    always.every(([name, value]) => canonicalize(content[name] ?? null) === canonicalize(value)) &&
    Object.keys(content).every((name) => fields.includes(name) || Object.hasOwn(fixed ?? {}, name));
  return isRight ? null : "body_differs";
}

/** The variables of a fixed GraphQL query that hold provider IDs: all that no caller may set. */
export function idsInQuery({ document, query }: ManifestEntry): Map<string, string> {
  const params = (query["properties"] ?? {}) as Record<string, unknown>;
  const names = [...(document ?? "").matchAll(/\$([A-Za-z_][A-Za-z0-9_]*)/g)].map(
    (m) => m[1] ?? "",
  );
  const ids = names.filter((name) => !Object.hasOwn(params, name));
  const placeholder = (name: string) =>
    name === "accountTag"
      ? "account_id"
      : name === "zoneTag"
        ? "zone_id"
        : name.replaceAll(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
  return new Map(ids.map((name) => [name, placeholder(name)]));
}

/**
 * The provider IDs that a GraphQL request names, by placeholder. Null unless it is the reviewed
 * query, word for word, limited to an account or a zone, with variables that fit its schema.
 */
export function graphqlIds(
  manifest: OperationManifest,
  entry: ManifestEntry,
  { headers, body }: Pick<HttpRequest, "headers" | "body">,
): Map<string, string> | null {
  const type = Object.entries(headers).find(([name]) => name.toLowerCase() === "content-type");
  const { query, variables, ...others } = plain(body) ?? {};
  if (type?.[1] !== "application/json" || Object.keys(others).length > 0) return null;
  if (entry.document === null || query !== entry.document || !isPlainObject(variables)) return null;
  const ids = new Map<string, string>();
  const reserved = idsInQuery(entry);
  for (const [name, placeholder] of reserved) {
    const id = variables[name];
    if (typeof id !== "string") return null;
    ids.set(placeholder, id);
  }
  if (!ids.has("account_id") && !ids.has("zone_id")) return null;
  const params = Object.entries(variables).filter(([name]) => !reserved.has(name));
  try {
    manifest.checkQuery(entry.descriptor.id, Object.fromEntries(params));
  } catch {
    return null;
  }
  return ids;
}

/** A JSON object in the one spelling that says the same to every reader. */
function plain(body: HttpRequest["body"]): Record<string, unknown> | null {
  if (typeof body !== "string") return null;
  try {
    const content: unknown = JSON.parse(body);
    // Written back it is the same text, so no name is there twice.
    return isPlainObject(content) && JSON.stringify(content) === body ? content : null;
  } catch {
    return null;
  }
}

/**
 * The provider ID that a query over a whole account is kept to. Null unless its filters are
 * exactly those that the transport puts around the ones of a caller, all joined with "and".
 */
export function confinedTo(
  { parameters: allowed, equals, targetKey, views }: Confinement,
  body: HttpRequest["body"],
): string | null {
  const { parameters, view } = plain(body) ?? {};
  if (!isPlainObject(parameters) || typeof view !== "string" || !views.includes(view)) return null;
  if (Object.keys(parameters).some((name) => !allowed.includes(name))) return null;
  const { filters, filterCombination } = parameters;
  if (filterCombination !== "and" || !Array.isArray(filters)) return null;
  const wanted = [...Object.entries(equals), [targetKey, null] as const];
  const [own, rest] = [filters.slice(0, wanted.length), filters.slice(wanted.length)];
  const last: unknown = own.at(-1);
  const target = isPlainObject(last) ? last["value"] : null;
  if (typeof target !== "string" || rest.length > 1) return null;
  const isOwn = wanted.every(([key, value], i) => {
    const filter = { kind: "filter", key, operation: "eq", type: "string", value: value ?? target };
    return canonicalize(own[i] ?? null) === canonicalize(filter);
  });
  const isInside = rest.every((one) => isPlainObject(one) && one["kind"] === "group");
  return isOwn && isInside ? target : null;
}
