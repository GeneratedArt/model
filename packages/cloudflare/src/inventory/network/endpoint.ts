import { ConnectorError } from "../../index.ts";

const ID = /^(\d+|[0-9a-f]{16,}|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;

/**
 * One spelling for each saved path. Variables lose their numbering, and a segment that looks like
 * an ID becomes a variable, because it can name a person or a work. A path that a server might read
 * in two ways is refused.
 */
export function normalizeEndpoint(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length > 512 ||
    !/^\/[A-Za-z0-9._~{}/-]*$/.test(value) ||
    /(^|\/)\.{1,2}(\/|$)/.test(value)
  ) {
    throw new ConnectorError("malformed_response", "endpoint path");
  }
  const segments = value.split("/").filter((s) => s !== "");
  return `/${segments.map((s) => (/^\{[^{}]+\}$/.test(s) || ID.test(s) ? "{id}" : s)).join("/")}`;
}
