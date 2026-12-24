import { type Revision, text } from "./revision.ts";
import { workerFacts, workerOf } from "./worker-config.ts";

export type FactKind =
  | "astro_adapter"
  | "binding"
  | "binding_use"
  | "contract_event"
  | "contract_function"
  | "cron"
  | "d1_statement"
  | "d1_table"
  | "deployment_registry"
  | "environment"
  | "http_route"
  | "indexed_event"
  | "output_path"
  | "queue"
  | "queue_message"
  | "registry_address"
  | "route"
  | "setting"
  | "storage_key"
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

const lineAt = (source: string, index: number): number => source.slice(0, index).split("\n").length;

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
    if (workerOf(path) !== undefined) facts.push(...workerFacts(path, source));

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
      // A Worker without a router compares the path itself.
      for (const [match, line] of matches(source, /url\.pathname [!=]== "(\/[^"]*)"/g)) {
        push("http_route", `${sourceOf}:${path}:pathname:${match[1] ?? ""}`, path, path, line);
      }
      for (const [match, line] of matches(source, /\b([A-Z_]+)\.send\(\{([^{}]*)\}\)/g)) {
        const [, binding = "", body = ""] = match;
        const type = /\btype: "([^"]+)"/.exec(body)?.[1] ?? "untyped";
        const fields = body.split(",").flatMap((f) => /^\s*(\w+)/.exec(f)?.[1] ?? []);
        push("queue_message", `${sourceOf}:${binding}:${type}`, fields.join(","), path, line);
      }
      // Keys written to R2 or KV are template strings assigned to a key or passed directly.
      for (const [match, line] of matches(
        source,
        /(?:\b\w*[kK]ey\s*=[^;`]*|\.(?:put|get)\(\s*)`([^`\n]+)`/g,
      )) {
        const pattern = match[1] ?? "";
        push("storage_key", `${sourceOf}:${path}:${pattern}`, pattern, path, line);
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
      // Every statement is kept as text, so that no change to a type or constraint is lost.
      const sql = source.replace(/--[^\n]*/g, (comment) => " ".repeat(comment.length));
      for (const [match, line] of matches(sql, /[^\s;][^;]*/g)) {
        const statement = match[0].trim().replace(/\s+/g, " ");
        push(
          "d1_statement",
          `${path}:${statement.split("(", 1)[0]?.trim() ?? ""}`,
          statement,
          path,
          line,
        );
      }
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
    if (chain !== undefined) {
      push("deployment_registry", chain, registryState(source, chain), path, 1);
      const { contracts = {} } = JSON.parse(source) as { contracts?: Record<string, unknown> };
      for (const [name, address] of Object.entries(contracts)) {
        const value = typeof address === "string" ? address : JSON.stringify(address);
        push("registry_address", `${chain}:${name}`, value, path, 1);
      }
    }

    if (path.startsWith(".github/workflows/")) {
      push("workflow", path, /^name:\s*(.+)$/m.exec(source)?.[1]?.trim() ?? "unnamed", path, 1);
      const code = source.replace(/(^|\s)#[^\n]*/g, (c) => c.replace(/[^\n]/g, " "));
      for (const [match, line] of matches(code, /jekyll build((?:\\\r?\n|[^\n])*)/g)) {
        const flag = /(?:^|\s)(?:--destination|-d)(?:=|\s+|(?<=-d))(\S+)/.exec(
          (match[1] ?? "").replace(/\\\r?\n/g, " "),
        );
        push("output_path", `${path}:jekyll`, flag?.[1] ?? "_site (tool default)", path, line);
      }
      for (const [match, line] of matches(code, /working-directory:\s*(\S+)/g)) {
        push("output_path", `${path}:working-directory`, match[1] ?? "", path, line);
      }
      // The step's own block ends at the next list item.
      for (const [match, line] of matches(
        code,
        /uses:\s*actions\/upload-(?:pages-)?artifact@[^\n]*((?:\n(?!\s*- )[^\n]*)*)/g,
      )) {
        const uploaded = /\n\s*path:\s*([^\n]+)/.exec(match[1] ?? "")?.[1]?.trim();
        push("output_path", `${path}:upload`, uploaded ?? "_site/ (action default)", path, line);
      }
    }
    if (/^(?:site\/)?_config[\w.-]*\.ya?ml$/.test(path)) {
      for (const [match, line] of matches(source, /^(source|destination):\s*([^\s#]+)/gm)) {
        push("output_path", `${path}:${match[1] ?? ""}`, match[2] ?? "", path, line);
      }
    }
    if (path === ".replit") {
      for (const [match, line] of matches(source, /^publicDir\s*=\s*"([^"]+)"/gm)) {
        push("output_path", `${path}:publicDir`, match[1] ?? "", path, line);
      }
    }
    if (/^app\/astro\.config\.\w+$/.test(path)) {
      for (const [match, line] of matches(source, /\b(outDir|srcDir|root):\s*["']([^"']+)["']/g)) {
        push("output_path", `${path}:${match[1] ?? ""}`, match[2] ?? "", path, line);
      }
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
