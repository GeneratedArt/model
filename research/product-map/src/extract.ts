import { sha256 } from "@generatedart/contracts";
import { type Revision, text } from "./revision.ts";
import { parseToml, type TomlEntry, type TomlValue } from "./toml.ts";

export type FactKind =
  | "astro_adapter"
  | "binding"
  | "binding_use"
  | "contract_event"
  | "contract_function"
  | "cron"
  | "d1_table"
  | "deployment_registry"
  | "http_route"
  | "indexed_event"
  | "output_path"
  | "queue"
  | "route"
  | "var"
  | "worker"
  | "workflow";

/** One mechanically extracted declaration. A fact says what the source declares, nothing more. */
export interface Fact {
  id: string;
  kind: FactKind;
  value: string;
  path: string;
  line: number;
}

const WORKER_CONFIG = /^workers\/([a-z0-9-]+)\/wrangler\.toml$/;
const lineAt = (source: string, index: number): number => source.slice(0, index).split("\n").length;

function show(value: TomlValue | undefined): string {
  return typeof value === "string" ? value : JSON.stringify(value ?? null);
}

function workerFacts(worker: string, path: string, entries: TomlEntry[]): Fact[] {
  const facts: Fact[] = [];
  const add = (kind: FactKind, name: string, value: string, line: number): void => {
    facts.push({ id: `${kind}:${worker}:${name}`, kind, value, path, line });
  };
  const sibling = (entry: TomlEntry, key: string): TomlValue | undefined =>
    entries.find((e) => e.table === entry.table && e.key === key)?.value;

  for (const entry of entries) {
    const scoped = /^env\.([^.]+)(?:\.(.*))?$/.exec(entry.table);
    const scope = scoped?.[1] ?? "default";
    const table = scoped === null ? entry.table : (scoped[2] ?? "");
    const { key, value, line } = entry;
    if (table === "" && key === "name") add("worker", scope, show(value), line);
    else if (table === "" && key === "routes") {
      for (const route of Array.isArray(value) ? value : []) {
        const pattern =
          typeof route === "object" && !Array.isArray(route) ? show(route["pattern"]) : show(route);
        add("route", `${scope}:${pattern}`, pattern, line);
      }
    } else if (
      table === "" &&
      key === "vars" &&
      typeof value === "object" &&
      !Array.isArray(value)
    ) {
      for (const [name, item] of Object.entries(value))
        add("var", `${scope}:${name}`, show(item), line);
    } else if (table === "vars") add("var", `${scope}:${key}`, show(value), line);
    else if (table === "triggers" && key === "crons") add("cron", scope, show(value), line);
    else if (table === "browser" && key === "binding") {
      add("binding", `${scope}:${show(value)}`, "browser", line);
    } else if (/^queues\.producers\.\d+$/.test(table) && key === "binding") {
      add("binding", `${scope}:${show(value)}`, `queue:${show(sibling(entry, "queue"))}`, line);
      add("queue", `${scope}:produces:${show(sibling(entry, "queue"))}`, "producer", line);
    } else if (/^queues\.consumers\.\d+$/.test(table) && key === "queue") {
      const dead = sibling(entry, "dead_letter_queue");
      add("queue", `${scope}:consumes:${show(value)}`, `consumer dlq=${show(dead)}`, line);
    } else if (key === "binding") {
      const kind = /^([a-z0-9_]+)(?:\.\d+)?$/.exec(table)?.[1];
      if (kind === undefined) throw new Error(`${path}:${line}: unknown binding table ${table}`);
      const target = sibling(entry, "database_name") ?? sibling(entry, "bucket_name");
      // An ID is configuration, not proof that a resource exists. A fingerprint is enough to
      // see whether two declarations name the same one.
      const id = sibling(entry, "database_id") ?? sibling(entry, "id");
      add(
        "binding",
        `${scope}:${show(value)}`,
        `${kind}${target === undefined ? "" : `:${show(target)}`}${id === undefined ? "" : ` id=${sha256(show(id)).slice(7, 19)}`}`,
        line,
      );
    }
  }
  return facts;
}

function* matches(source: string, pattern: RegExp): Generator<[RegExpExecArray, number]> {
  for (const match of source.matchAll(pattern)) yield [match, lineAt(source, match.index)];
}

/** `event X(address indexed a, string b)` becomes `X(address indexed,string)`. */
export function eventSignature(name: string, parameters: string): string {
  const types = parameters
    .split(",")
    .map((p) => p.trim().split(/\s+/))
    .map((p) => (p[1] === "indexed" ? `${p[0] ?? ""} indexed` : (p[0] ?? "")));
  return `${name}(${types.filter(Boolean).join(",")})`;
}

export function extractFacts(revision: Revision): Fact[] {
  const facts: Fact[] = [];
  const push = (kind: FactKind, name: string, value: string, path: string, line: number): void => {
    facts.push({ id: `${kind}:${name}`, kind, value, path, line });
  };

  for (const path of [...revision.files.keys()].sort()) {
    const source = text(revision, path) ?? "";
    const worker = WORKER_CONFIG.exec(path)?.[1];
    if (worker !== undefined) facts.push(...workerFacts(worker, path, parseToml(source)));

    const sourceOf = /^workers\/([a-z0-9-]+)\/src\/.*\.ts$/.exec(path)?.[1];
    if (sourceOf !== undefined) {
      const seen = new Set<string>();
      for (const [match, line] of matches(source, /\benv\.([A-Z][A-Z0-9_]+)\b/g)) {
        const name = match[1] ?? "";
        if (seen.has(name)) continue;
        seen.add(name);
        push("binding_use", `${sourceOf}:${name}:${path}`, "referenced", path, line);
      }
      for (const [match, line] of matches(
        source,
        /\b([a-z]+)(?:Routes)?\.(get|post|put|patch|delete)\(\s*"(\/[^"]*)"/g,
      )) {
        const [, router = "", method = "", route = ""] = match;
        push(
          "http_route",
          `${sourceOf}:${path}:${router}:${method.toUpperCase()} ${route}`,
          path,
          path,
          line,
        );
      }
      for (const [match, line] of matches(source, /"event (\w+)\(([^)]*)\)"/g)) {
        const name = match[1] ?? "";
        push(
          "indexed_event",
          `${sourceOf}:${path}:${name}`,
          eventSignature(name, match[2] ?? ""),
          path,
          line,
        );
      }
    }

    if (/^contracts\/src\/\w+\.sol$/.test(path)) {
      // One file can declare several contracts or interfaces. Name facts after the enclosing one.
      const within = (index: number): string =>
        [...source.matchAll(/^(?:abstract )?(?:contract|interface|library) (\w+)/gm)].findLast(
          (m) => m.index < index,
        )?.[1] ?? "unknown";
      for (const [match, line] of matches(source, /^\s*event (\w+)\(([^)]*)\);/gm)) {
        const name = match[1] ?? "";
        push(
          "contract_event",
          `${within(match.index)}:${name}`,
          eventSignature(name, match[2] ?? ""),
          path,
          line,
        );
      }
      for (const [match, line] of matches(source, /^ {4}function (\w+)\(([^)]*)\)([^{;]*)/gm)) {
        const visibility = /\b(external|public)\b/.exec(match[3] ?? "")?.[1];
        if (visibility === undefined) continue;
        const name = match[1] ?? "";
        push(
          "contract_function",
          `${within(match.index)}:${name}`,
          eventSignature(name, (match[2] ?? "").replace(/\/\*.*?\*\//g, "")),
          path,
          line,
        );
      }
    }

    if (/^workers\/[^/]+\/migrations\/.*\.sql$/.test(path)) {
      for (const [match, line] of matches(
        source,
        /CREATE TABLE (?:IF NOT EXISTS )?(\w+) \(([\s\S]*?)\n\);/g,
      )) {
        const columns = (match[2] ?? "")
          .split("\n")
          .map((l) => /^\s+([a-z_0-9]+)\s/.exec(l)?.[1])
          .filter((c) => c !== undefined);
        push("d1_table", match[1] ?? "", columns.join(","), path, line);
      }
    }

    const chain = /^contracts\/deployments\/(\d+)\.json$/.exec(path)?.[1];
    if (chain !== undefined)
      push("deployment_registry", chain, registryState(source, chain), path, 1);

    if (path.startsWith(".github/workflows/")) {
      push("workflow", path, /^name:\s*(.+)$/m.exec(source)?.[1]?.trim() ?? "unnamed", path, 1);
      for (const [match, line] of matches(source, /run:.*jekyll build([^\n]*)/g)) {
        const destination = /--destination\s+(\S+)/.exec(match[1] ?? "")?.[1];
        push("output_path", `${path}:jekyll`, destination ?? "_site (tool default)", path, line);
      }
    }
    if (path === "wrangler.jsonc") {
      for (const [match, line] of matches(source, /"directory":\s*"([^"]+)"/g)) {
        push("output_path", `${path}:assets.directory`, match[1] ?? "", path, line);
      }
    }
    if (path === ".replit") {
      for (const [match, line] of matches(source, /^publicDir\s*=\s*"([^"]+)"/gm)) {
        push("output_path", `${path}:publicDir`, match[1] ?? "", path, line);
      }
    }
    if (/^app\/astro\.config\.\w+$/.test(path)) {
      for (const [match, line] of matches(source, /adapter:\s*(\w+)\(([^)]*)\)/g)) {
        const output = /output:\s*"(\w+)"/.exec(source)?.[1] ?? "static";
        push(
          "astro_adapter",
          path,
          `${match[1] ?? ""}(${match[2] ?? ""}) output=${output}`,
          path,
          line,
        );
      }
    }
  }

  // A repeated declaration keeps its own identity, numbered in source order.
  const seen = new Map<string, number>();
  for (const fact of facts) {
    const n = (seen.get(fact.id) ?? 0) + 1;
    seen.set(fact.id, n);
    if (n > 1) fact.id = `${fact.id}#${n}`;
  }
  facts.sort((a, b) => (a.id < b.id ? -1 : 1));
  return facts;
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/**
 * A registry never proves a deployment. The best it can say is that an address is recorded.
 * Empty, placeholder, malformed or cross-chain registries stay `unverified`.
 */
export function registryState(source: string, expectedChain: string): string {
  const parsed = JSON.parse(source) as {
    chainId?: unknown;
    contracts?: Record<string, unknown>;
    projects?: Record<string, unknown>;
  };
  if (String(parsed.chainId) !== expectedChain) return "unverified:chain_mismatch";
  const addresses = Object.values(parsed.contracts ?? {});
  if (addresses.length === 0 || addresses.every((a) => a === null)) return "unverified:empty";
  if (!addresses.every((a) => typeof a === "string" && ADDRESS.test(a) && !/^0x0{40}$/.test(a))) {
    return "unverified:incomplete_or_placeholder";
  }
  return "unverified:address_recorded_without_chain_evidence";
}
