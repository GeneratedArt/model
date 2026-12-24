import { type Check, compileSchema, type HttpRequest } from "../../core/contracts/index.ts";
import type { ManifestEntry } from "../../core/operations/index.ts";

const checks = new WeakMap<object, Check<unknown>>();
function checkOf({ query }: ManifestEntry): Check<unknown> {
  const known = checks.get(query) ?? compileSchema(query);
  checks.set(query, known);
  return known;
}

/**
 * What a read sends beyond its address, compared with the reviewed operation. Nobody approves a
 * read, so nothing else would notice another query in its body or a filter that widens it.
 * Null means that it fits.
 */
export function readProblem(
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
    const isNumber = properties[name]?.type === "integer" && String(Number(value)) === value;
    given.set(name, isNumber ? Number(value) : value);
  }
  for (const name of paging) if (name !== undefined && name !== null) given.delete(name);
  try {
    checkOf(entry)(Object.fromEntries(given));
  } catch {
    return "query_differs";
  }
  const type = Object.entries(headers).find(([name]) => name.toLowerCase() === "content-type");
  const { body: allowed } = entry;
  if (type?.[1] !== allowed?.contentType) return "content_type_differs";
  if (allowed === null) return body === null ? null : "body_not_expected";
  if (typeof body !== "string") return "body_differs";
  if (allowed.fixed !== null) return body === JSON.stringify(allowed.fixed) ? null : "body_differs";
  try {
    const content: unknown = JSON.parse(body);
    const isPlain = typeof content === "object" && content !== null && !Array.isArray(content);
    // Written back it is the same text, so no name is there twice.
    const fits = isPlain && JSON.stringify(content) === body;
    return fits && Object.keys(content).every((name) => allowed.fields.includes(name))
      ? null
      : "body_differs";
  } catch {
    return "body_differs";
  }
}
