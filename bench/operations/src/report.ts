import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { declaredNames, parseToml, type TomlTable, type TomlValue } from "./bindings.ts";
import { compareWithMatrix, extractRoutes } from "./extract.ts";
import type { Matrix } from "./matrix.ts";

export const WORKERS = ["api", "capture", "renderer", "indexer", "github-bot"] as const;

export interface BindingRow {
  worker: string;
  environment: string;
  missing: string[];
  /** Always `unknown` here. Configuration on disk does not show what is deployed. */
  observed: "unknown";
  exercised: "unknown";
}

/** Names that the worker's `Env` type requires. Optional ones are listed apart. */
export function requiredNames(source: string): { required: string[]; optional: string[] } | null {
  const body = /export interface Env \{([\s\S]*?)\n\}/.exec(source)?.[1];
  if (body === undefined) return null;
  const required: string[] = [];
  const optional: string[] = [];
  for (const m of body.matchAll(/^\s*([A-Z][A-Z0-9_]*)(\?)?:/gm))
    (m[2] ? optional : required).push(m[1] ?? "");
  return { required, optional };
}

export function bindingRows(worker: string, config: TomlTable, required: string[]): BindingRow[] {
  const envs = config["env"];
  const names =
    typeof envs === "object" && !Array.isArray(envs) ? [null, ...Object.keys(envs)] : [null];
  return names.map((environment) => {
    const declared = declaredNames(config, environment);
    return {
      worker,
      environment: environment ?? "(top level)",
      missing: required.filter((n) => !declared?.has(n)),
      observed: "unknown",
      exercised: "unknown",
    };
  });
}

/** Queues that a worker sends to or gives up to, and that no worker reads. */
export function unreadQueues(configs: readonly TomlTable[]): string[] {
  const read = new Set<TomlValue>();
  const filled = new Set<string>();
  const items = (value: TomlValue | undefined) =>
    (Array.isArray(value) ? value : []).filter(
      (v): v is TomlTable => typeof v === "object" && !Array.isArray(v),
    );
  const scopes = configs.flatMap((config) => {
    const envs = config["env"];
    const named = typeof envs === "object" && !Array.isArray(envs) ? Object.values(envs) : [];
    return [config, ...items(named)];
  });
  for (const config of scopes) {
    const queues = config["queues"];
    if (typeof queues !== "object" || Array.isArray(queues)) continue;
    for (const p of items(queues["producers"]))
      if (typeof p["queue"] === "string") filled.add(p["queue"]);
    for (const c of items(queues["consumers"])) {
      if (c["queue"] !== undefined) read.add(c["queue"]);
      if (typeof c["dead_letter_queue"] === "string") filled.add(c["dead_letter_queue"]);
    }
  }
  return [...filled].filter((q) => !read.has(q)).sort();
}

const gitBlob = (data: Buffer) =>
  createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex");

/** Reads a local checkout of the product. It opens files and does nothing else. */
export function report(matrix: Matrix, source: string) {
  const at = (path: string) => join(source, path);
  const problems: string[] = [];
  const files = new Map<string, string>();
  for (const [path, blob] of Object.entries(matrix.blobs)) {
    if (!existsSync(at(path))) {
      problems.push(`file missing: ${path}`);
      continue;
    }
    const data = readFileSync(at(path));
    if (gitBlob(data) !== blob) problems.push(`file changed since review: ${path}`);
    files.set(path, data.toString("utf8"));
  }
  const reviewed = new Set(Object.keys(matrix.blobs));
  for (const name of readdirSync(at("workers/api/src"), { recursive: true, encoding: "utf8" })) {
    const path = `workers/api/src/${name}`;
    if (name.endsWith(".ts") && !reviewed.has(path)) problems.push(`file not reviewed: ${path}`);
  }
  for (const worker of WORKERS)
    if (!reviewed.has(`workers/${worker}/wrangler.toml`))
      problems.push(`file not reviewed: workers/${worker}/wrangler.toml`);
  const found = extractRoutes("workers/api/src/index.ts", files);
  problems.push(...compareWithMatrix(matrix, found));

  const configs: TomlTable[] = [];
  const bindings: BindingRow[] = [];
  const optionalSecrets: Record<string, string[]> = {};
  for (const worker of WORKERS) {
    const config = parseToml(readFileSync(at(`workers/${worker}/wrangler.toml`), "utf8"));
    configs.push(config);
    const envFile = worker === "api" ? "lib/env.ts" : "index.ts";
    const names = requiredNames(readFileSync(at(`workers/${worker}/src/${envFile}`), "utf8"));
    if (!names) {
      problems.push(`no Env type: ${worker}`);
      continue;
    }
    optionalSecrets[worker] = names.optional;
    bindings.push(...bindingRows(worker, config, names.required));
  }
  return {
    schema: "generatedart.operations-report/v1" as const,
    repository: matrix.repository,
    revision: matrix.revision,
    routes: matrix.routes.length,
    problems,
    /** Not read by the extractor. A changed file is a problem of its own. */
    fallbacks: found.fallbacks,
    bindings,
    unreadQueues: unreadQueues(configs),
    optionalSecrets,
    /** Nothing was deployed, called or read from a live account. */
    live: "not run" as const,
  };
}
