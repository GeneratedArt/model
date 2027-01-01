import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isPlainObject } from "../../../packages/contracts/src/index.ts";

const cwd = fileURLToPath(new URL("../../..", import.meta.url));

export interface HistoryQuery {
  readonly text: string;
  readonly locale: string;
  readonly place?: string;
  readonly medium?: string;
  readonly date?: readonly [number, number];
  readonly relation?: string;
  readonly withdrawnSources?: readonly string[];
}

function validDateRange(value: unknown) {
  if (!Array.isArray(value) || value.length !== 2) return false;
  const [first, last] = value as readonly unknown[];
  return (
    typeof first === "number" &&
    typeof last === "number" &&
    Number.isInteger(first) &&
    Number.isInteger(last) &&
    first >= -10_000 &&
    last <= 2500 &&
    first <= last
  );
}

export function historicalEvidence(query: HistoryQuery) {
  const withdrawals = query.withdrawnSources ?? [];
  if (
    typeof query.text !== "string" ||
    query.text.trim().length === 0 ||
    query.text.length > 200 ||
    !query.text.isWellFormed() ||
    !/^[a-z]{2,3}(?:-[A-Z]{2})?$/u.test(query.locale) ||
    [query.place, query.medium, query.relation].some(
      (value) =>
        value !== undefined &&
        (typeof value !== "string" || !/^[a-z][a-z0-9-]{0,79}$/u.test(value)),
    ) ||
    (query.date !== undefined && !validDateRange(query.date)) ||
    !Array.isArray(withdrawals) ||
    withdrawals.length > 256 ||
    withdrawals.some(
      (id: unknown) =>
        typeof id !== "string" || id.length > 80 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(id),
    )
  ) {
    throw new Error("invalid_history_query");
  }
  const child = spawnSync("python3", ["-B", "knowledge/art-history/src/query_history.py"], {
    cwd,
    encoding: "utf8",
    timeout: 5000,
    maxBuffer: 128_000,
    input: JSON.stringify({
      text: query.text.trim(),
      locale: query.locale,
      place: query.place ?? null,
      medium: query.medium ?? null,
      date: query.date ?? null,
      relation: query.relation ?? null,
      withdrawnSources: [...new Set(withdrawals)],
    }),
  });
  if (child.error || child.status !== 0) throw new Error("history_unavailable");
  const parsed: unknown = JSON.parse(child.stdout);
  if (!isPlainObject(parsed)) throw new Error("invalid_history_receipt");
  const records = parsed["records"];
  if (
    !Array.isArray(records) ||
    records.length > 8 ||
    parsed["outcome"] !== (records.length === 0 ? "abstain" : "found")
  ) {
    throw new Error("invalid_history_receipt");
  }
  return records.map((item: unknown) => {
    if (
      !isPlainObject(item) ||
      item["status"] !== "approved" ||
      item["assetPermission"] !== "none" ||
      typeof item["id"] !== "string" ||
      typeof item["note"] !== "string"
    )
      throw new Error("invalid_history_receipt");
    const citations = item["citations"];
    if (!Array.isArray(citations) || citations.length === 0 || citations.length > 6)
      throw new Error("invalid_history_receipt");
    return {
      id: item["id"],
      observation: item["note"],
      assetPermission: "none" as const,
      citations: citations.map((cite: unknown) => {
        if (
          !isPlainObject(cite) ||
          cite["access"] !== "read" ||
          cite["permission"] !== "citation-only" ||
          typeof cite["url"] !== "string" ||
          !cite["url"].startsWith("https://") ||
          typeof cite["locator"] !== "string" ||
          typeof cite["revision"] !== "string" ||
          !/^[0-9a-f]{40,64}$/u.test(cite["revision"]) ||
          typeof cite["contentDigest"] !== "string" ||
          !/^[0-9a-f]{64}$/u.test(cite["contentDigest"])
        )
          throw new Error("invalid_history_receipt");
        return {
          url: cite["url"],
          locator: cite["locator"],
          revision: cite["revision"],
          digest: cite["contentDigest"],
        };
      }),
    };
  });
}
