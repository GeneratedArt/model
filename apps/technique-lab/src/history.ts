import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isPlainObject } from "../../../packages/contracts/src/index.ts";

const cwd = fileURLToPath(new URL("../../..", import.meta.url));

export interface HistoryQuery {
  readonly text: string;
  readonly locale: string;
}

export function historicalEvidence(query: HistoryQuery) {
  if (
    typeof query.text !== "string" ||
    query.text.trim().length === 0 ||
    query.text.length > 200 ||
    !query.text.isWellFormed() ||
    !/^[a-z]{2,3}(?:-[A-Z]{2})?$/u.test(query.locale)
  ) {
    throw new Error("invalid_history_query");
  }
  const child = spawnSync(
    "python3",
    [
      "-B",
      "labs/viewpoint-studies/studio.py",
      `--research=${query.text}`,
      `--language=${query.locale}`,
      "--mode",
      "facts",
    ],
    { cwd, encoding: "utf8", timeout: 5000, maxBuffer: 128_000 },
  );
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
          typeof cite["revision"] !== "string"
        )
          throw new Error("invalid_history_receipt");
        return { url: cite["url"], locator: cite["locator"], revision: cite["revision"] };
      }),
    };
  });
}
