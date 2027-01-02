import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isPlainObject, sha256, sliceLines, structuredDigest } from "@generatedart/contracts";
import { passages, type GraphStore, type Project } from "@generatedart/repo-graph";
import { words } from "./words.ts";
import type { localRetrieval } from "./local-retrieval.ts";

const worker = fileURLToPath(
  new URL("../../../native/python/retrieval/worker.py", import.meta.url),
);
export const NATIVE_MODES = [
  "lexical",
  "symbol",
  "fusion",
  "dense",
  "learned-fusion",
  "rerank-10",
  "rerank-25",
] as const;
export type NativeMode = (typeof NATIVE_MODES)[number];

interface Use {
  readonly text: string;
  readonly revision: string;
  readonly purpose: string;
  readonly at: string;
}

/** Fixture transport over the authorized GraphStore selection. No duplicate repository database. */
export function rankNative(
  project: Project,
  query: Use,
  files: ReturnType<GraphStore["files"]>,
  epoch: string,
  mode: NativeMode,
  local?: ReturnType<typeof localRetrieval>,
  completeCorpus = false,
) {
  if (!NATIVE_MODES.includes(mode) || query.text.length > 800)
    throw new Error("invalid_native_query");
  if (
    (mode === "dense" || mode === "learned-fusion" || mode.startsWith("rerank-")) &&
    local === undefined
  )
    throw new Error("local_retrieval_approval_required");
  const algorithm = mode === "learned-fusion" ? "fusion" : mode;
  const queryWords = new Set(words(query.text));
  const options = files
    .flatMap((file) =>
      passages(file.path, file.source, file.facts)
        .filter((passage) => passage.label.length <= 160)
        .map((passage) => {
          const body = new Set(words(passage.text));
          const names = new Set(words(`${passage.label} ${passage.path}`));
          const priority = [...queryWords].reduce(
            (score, token) => score + (names.has(token) ? 2 : 0) + (body.has(token) ? 1 : 0),
            0,
          );
          return { file, passage, priority };
        }),
    )
    .sort((a, b) => b.priority - a.priority || (a.passage.id < b.passage.id ? -1 : 1));
  const boundedCorpus = completeCorpus || local !== undefined;
  if (boundedCorpus && options.length > 512) throw new Error("native_complete_corpus_budget");
  const chunks = [];
  let total = 0;
  for (const { file, passage } of options.slice(0, 512)) {
    const bytes = sliceLines(Buffer.from(file.source), passage.start, passage.end);
    if (bytes.length > 60_000) continue;
    const digest = sha256(bytes);
    const source = {
      id: structuredDigest("native-chunk/1", [
        project.repositoryId,
        query.revision,
        file.path,
        file.blob,
        passage.start,
        passage.end,
        passage.label,
        digest,
      ]).slice(7),
      repository_id: project.repositoryId,
      namespace: project.namespace,
      revision: query.revision,
      path: file.path,
      blob: file.blob,
      start: passage.start,
      end: passage.end,
      symbol: passage.label,
      digest,
      purposes: [query.purpose],
      expires: null,
      classification: project.classification,
    };
    const chunk = { source, text: Buffer.from(bytes).toString("utf8") };
    total += Buffer.byteLength(JSON.stringify(chunk));
    if (total > 3_000_000) break;
    chunks.push(chunk);
  }
  if (
    (boundedCorpus && chunks.length !== options.length) ||
    (local !== undefined && chunks.length === 0)
  )
    throw new Error("native_complete_corpus_budget");
  const request = {
    query: query.text,
    mode: algorithm,
    limit: 5,
    epoch,
    scope: {
      repository_id: project.repositoryId,
      namespace: project.namespace,
      revision: query.revision,
      purpose: query.purpose,
      at: query.at,
      classification: project.classification,
    },
    chunks,
  };
  const learned = local?.run(request);
  let parsed: unknown;
  if (learned === undefined) {
    const payload = JSON.stringify(request);
    if (Buffer.byteLength(payload) > 4_000_000) throw new Error("native_context_budget");
    const child = spawnSync("python3", ["-I", "-S", "-B", worker], {
      input: payload,
      encoding: "utf8",
      timeout: 8000,
      maxBuffer: 128_000,
    });
    if (child.error !== undefined || child.status !== 0)
      throw new Error("native_retrieval_unavailable");
    parsed = JSON.parse(child.stdout);
  } else {
    if (learned.evidence.vectors !== chunks.length + 1)
      throw new Error("invalid_local_retrieval_receipt");
    parsed = learned.result;
  }
  if (
    !isPlainObject(parsed) ||
    parsed["version"] !== "repo-retrieval/1" ||
    parsed["mode"] !== algorithm ||
    !Array.isArray(parsed["hits"]) ||
    parsed["hits"].length > 5
  ) {
    throw new Error("invalid_native_receipt");
  }
  const expected = new Map(
    chunks.map(({ source: s }) => [
      s.id,
      {
        id: s.id,
        repositoryId: s.repository_id,
        namespace: s.namespace,
        revision: s.revision,
        path: s.path,
        blob: s.blob,
        start: s.start,
        end: s.end,
        symbol: s.symbol,
        digest: s.digest,
      },
    ]),
  );
  const seen = new Set<string>();
  const hits = parsed["hits"].map((item: unknown) => {
    if (!isPlainObject(item) || typeof item["id"] !== "string" || seen.has(item["id"])) {
      throw new Error("invalid_native_receipt");
    }
    const match = expected.get(item["id"]);
    if (
      match === undefined ||
      structuredDigest("retrieval-hit/1", item) !== structuredDigest("retrieval-hit/1", match)
    ) {
      throw new Error("unverified_native_location");
    }
    seen.add(match.id);
    return match;
  });
  return {
    hits,
    considered: options.length,
    retained: chunks.length,
    execution: learned?.evidence ?? null,
  };
}
