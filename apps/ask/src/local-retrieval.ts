import { spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { isPlainObject, isSafeRelativePath, sha256 } from "@generatedart/contracts";
import { requireOutsideWorkTree } from "../../../packages/evidence-store/src/index.ts";
import type { Project } from "@generatedart/repo-graph";

const MiB = 1024 ** 2;
const PYTHON = "/usr/bin/python3";
const root = new URL("../../../native/python/retrieval/", import.meta.url);
const digest = /^[a-f0-9]{64}$/u;
const token = /^[a-zA-Z0-9._:-]{1,128}$/u;
export type LearnedMode = "dense" | "fusion" | "rerank-10" | "rerank-25";
export type RetrievalScope = { revision: string; purpose: string; at: string };

function object(value: unknown, required: readonly string[], optional: readonly string[] = []) {
  if (
    !isPlainObject(value) ||
    required.some((key) => !Object.hasOwn(value, key)) ||
    Object.keys(value).some((key) => !required.includes(key) && !optional.includes(key))
  )
    throw new Error("invalid_local_retrieval_approval");
  return value;
}

function syntax(value: unknown, format: RegExp) {
  if (typeof value !== "string" || !format.test(value))
    throw new Error("invalid_local_retrieval_approval");
  return value;
}

function location(value: unknown, kind: "file" | "directory", cap = 0) {
  if (typeof value !== "string" || !isAbsolute(value) || realpathSync(value) !== value)
    throw new Error("invalid_local_retrieval_path");
  requireOutsideWorkTree(value);
  const stat = statSync(value);
  if (
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0 ||
    (kind === "directory"
      ? !stat.isDirectory()
      : !stat.isFile() || stat.size < 1 || stat.size > cap)
  )
    throw new Error("invalid_local_retrieval_path");
  return value;
}

function readApproval(path: string) {
  const fd = openSync(
    location(path, "file", 65_536),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = fstatSync(fd);
    if (
      !info.isFile() ||
      (info.mode & 0o077) !== 0 ||
      info.uid !== process.getuid?.() ||
      info.size > 65_536
    )
      throw new Error("invalid_local_retrieval_path");
    const bytes = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = readSync(fd, bytes, length, bytes.length - length, null);
      if (read === 0) break;
      length += read;
    }
    if (length !== info.size || fstatSync(fd).ctimeMs !== info.ctimeMs)
      throw new Error("local_retrieval_approval_changed");
    const value: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)),
    );
    return { value, identity: sha256(bytes.subarray(0, length)) };
  } finally {
    closeSync(fd);
  }
}

function model(value: unknown, embedding: boolean) {
  const keys = ["graph", "graphDigest", "tokenizer", "tokenizerDigest", "maxTokens", "output"];
  const entry = object(value, embedding ? [...keys, "pooling", "dimensions"] : keys);
  const maxTokens = entry["maxTokens"];
  if (
    typeof maxTokens !== "number" ||
    !Number.isSafeInteger(maxTokens) ||
    maxTokens < 8 ||
    maxTokens > 1024
  )
    throw new Error("invalid_local_retrieval_approval");
  const spec = {
    graphDigest: syntax(entry["graphDigest"], digest),
    tokenizerDigest: syntax(entry["tokenizerDigest"], digest),
    output: syntax(entry["output"], token),
    maxTokens,
  };
  const dimensions = entry["dimensions"];
  const pooling = entry["pooling"];
  if (
    embedding &&
    ((pooling !== "mean" && pooling !== "sentence") ||
      typeof dimensions !== "number" ||
      !Number.isSafeInteger(dimensions) ||
      dimensions < 1 ||
      dimensions > 512)
  )
    throw new Error("invalid_local_retrieval_approval");
  return {
    graph: location(entry["graph"], "file", 512 * MiB),
    tokenizer: location(entry["tokenizer"], "file", 16 * MiB),
    spec: { ...spec, ...(embedding ? { pooling, dimensions } : {}) },
  };
}

/** Revalidates one human-issued approval and starts one offline, disposable CPU process. */
export function localRetrieval(
  path: string,
  project: Project,
  scope: RetrievalScope,
  mode: LearnedMode,
) {
  const { value, identity } = readApproval(path);
  const profile = object(
    value,
    [
      "version",
      "repositoryId",
      "namespace",
      "classification",
      "revision",
      "purpose",
      "validUntil",
      "paths",
      "pythonDigest",
      "runtimeDigest",
      "sitePackages",
      "embedding",
    ],
    ["reranker"],
  );
  const validUntil = profile["validUntil"];
  const paths = profile["paths"];
  if (
    profile["version"] !== 1 ||
    profile["repositoryId"] !== project.repositoryId ||
    profile["namespace"] !== project.namespace ||
    profile["classification"] !== project.classification ||
    profile["revision"] !== scope.revision ||
    !Number.isFinite(Date.parse(scope.at)) ||
    profile["purpose"] !== scope.purpose ||
    typeof validUntil !== "string" ||
    !Number.isFinite(Date.parse(validUntil)) ||
    new Date(validUntil).toISOString() !== validUntil ||
    Date.parse(validUntil) <= Math.max(Date.now(), Date.parse(scope.at)) ||
    !Array.isArray(paths) ||
    paths.length === 0 ||
    paths.length > 512 ||
    !paths.every(
      (entry: unknown): entry is string =>
        typeof entry === "string" && entry.length <= 512 && isSafeRelativePath(entry),
    ) ||
    new Set(paths).size !== paths.length
  )
    throw new Error("local_retrieval_scope_refused");
  const pythonDigest = syntax(profile["pythonDigest"], digest);
  const runtimeDigest = syntax(profile["runtimeDigest"], digest);
  const sitePackages = location(profile["sitePackages"], "directory");
  const embedding = model(profile["embedding"], true);
  const reranker = mode.startsWith("rerank-") ? model(profile["reranker"], false) : null;
  const check = () => {
    if (Date.parse(validUntil) <= Date.now() || readApproval(path).identity !== identity)
      throw new Error("local_retrieval_approval_changed");
  };
  return {
    paths: new Set(paths),
    run(request: unknown): { result: unknown; evidence: LocalExecution } {
      check();
      if (process.platform !== "linux" || sha256(readFileSync(PYTHON)).slice(7) !== pythonDigest)
        throw new Error("local_retrieval_runtime_unavailable");
      const args = [
        "--unshare-all",
        "--unshare-user",
        "--disable-userns",
        "--assert-userns-disabled",
        "--die-with-parent",
        "--new-session",
        "--cap-drop",
        "ALL",
        "--ro-bind",
        "/usr",
        "/usr",
        "--ro-bind-try",
        "/lib",
        "/lib",
        "--ro-bind-try",
        "/lib64",
        "/lib64",
        "--dev",
        "/dev",
        "--proc",
        "/proc",
        "--size",
        "16777216",
        "--tmpfs",
        "/tmp",
        "--chdir",
        "/tmp",
        "--ro-bind",
        sitePackages,
        "/approved-packages",
        "--dir",
        "/approved-assets",
        "--ro-bind",
        embedding.graph,
        "/approved-assets/embed.onnx",
        "--ro-bind",
        embedding.tokenizer,
        "/approved-assets/embed.json",
        ...(reranker === null
          ? []
          : [
              "--ro-bind",
              reranker.graph,
              "/approved-assets/rank.onnx",
              "--ro-bind",
              reranker.tokenizer,
              "/approved-assets/rank.json",
            ]),
        "--dir",
        "/worker",
        ...["worker.py", "retrieval.py", "local_models.py"].flatMap((file) => [
          "--ro-bind",
          fileURLToPath(new URL(file, root)),
          `/worker/${file}`,
        ]),
        ...["net", "mnt", "user"].flatMap((name) => [
          "--setenv",
          `GENERATEDART_HOST_${name.toUpperCase()}`,
          readlinkSync(`/proc/self/ns/${name}`),
        ]),
        "--",
        "/usr/bin/prlimit",
        "--as=4294967296",
        "--cpu=45",
        "--nofile=64",
        "--core=0",
        "--",
        PYTHON,
        "-I",
        "-S",
        "-B",
        "/worker/worker.py",
        "--local-onnx",
      ];
      const input = JSON.stringify({
        request,
        models: { runtimeDigest, embedding: embedding.spec, reranker: reranker?.spec ?? null },
      });
      if (Buffer.byteLength(input) > 4_000_000) throw new Error("native_context_budget");
      const timeout = Math.min(50_000, Date.parse(validUntil) - Date.now());
      if (timeout <= 0) throw new Error("local_retrieval_approval_changed");
      const child = spawnSync("/usr/bin/bwrap", args, {
        env: {},
        input,
        timeout,
        killSignal: "SIGKILL",
        encoding: "utf8",
        maxBuffer: 128_000,
      });
      if (child.error !== undefined || child.status !== 0)
        throw new Error("local_retrieval_runtime_unavailable");
      check();
      const result: unknown = JSON.parse(child.stdout);
      if (!isPlainObject(result)) throw new Error("invalid_local_retrieval_receipt");
      const proof = object(result["execution"], [
        "runtime",
        "runtimeDigest",
        "embeddingDigest",
        "embeddingTokenizerDigest",
        "rerankerDigest",
        "rerankerTokenizerDigest",
        "vectors",
        "pairs",
      ]);
      if (
        proof["runtime"] !== "onnxruntime-cpu" ||
        proof["runtimeDigest"] !== runtimeDigest ||
        proof["embeddingDigest"] !== embedding.spec.graphDigest ||
        proof["embeddingTokenizerDigest"] !== embedding.spec.tokenizerDigest ||
        proof["rerankerDigest"] !== (reranker?.spec.graphDigest ?? null) ||
        proof["rerankerTokenizerDigest"] !== (reranker?.spec.tokenizerDigest ?? null) ||
        typeof proof["vectors"] !== "number" ||
        !Number.isSafeInteger(proof["vectors"]) ||
        proof["vectors"] < 2 ||
        proof["vectors"] > 513 ||
        typeof proof["pairs"] !== "number" ||
        !Number.isSafeInteger(proof["pairs"]) ||
        proof["pairs"] < 0 ||
        proof["pairs"] > (mode === "rerank-25" ? 25 : mode === "rerank-10" ? 10 : 0)
      )
        throw new Error("invalid_local_retrieval_receipt");
      return {
        result,
        evidence: {
          runtime: "onnxruntime-cpu",
          runtimeDigest,
          pythonDigest,
          approvalDigest: identity,
          embeddingDigest: embedding.spec.graphDigest,
          embeddingTokenizerDigest: embedding.spec.tokenizerDigest,
          rerankerDigest: reranker?.spec.graphDigest ?? null,
          rerankerTokenizerDigest: reranker?.spec.tokenizerDigest ?? null,
          vectors: proof["vectors"],
          pairs: proof["pairs"],
        },
      };
    },
  };
}

export interface LocalExecution {
  readonly runtime: "onnxruntime-cpu";
  readonly runtimeDigest: string;
  readonly pythonDigest: string;
  readonly approvalDigest: string;
  readonly embeddingDigest: string;
  readonly embeddingTokenizerDigest: string;
  readonly rerankerDigest: string | null;
  readonly rerankerTokenizerDigest: string | null;
  readonly vectors: number;
  readonly pairs: number;
}
