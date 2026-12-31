/**
 * Turns per-file facts into one graph. Every edge cites the lines that justify it. A target that
 * cannot be found inside the same namespace is kept as an explicit unresolved or external edge.
 */
import { sha256 } from "@generatedart/contracts";
import { list, members, text, type Fact, type FactValue } from "./facts.ts";

export type NodeKind =
  | "file"
  | "symbol"
  | "route"
  | "table"
  | "queue"
  | "worker"
  | "contract"
  | "contract_function"
  | "event"
  | "test"
  | "message"
  | "global"
  | "workflow"
  | "workflow_job"
  | "layout"
  | "package";

export type EdgeKind =
  | "defines"
  | "imports"
  | "calls"
  | "mounts"
  | "guards"
  | "produces"
  | "consumes"
  | "reads"
  | "writes"
  | "mirrors"
  | "indexes"
  | "emits"
  | "listens"
  | "assigns"
  | "tests"
  | "triggers"
  | "embeds"
  | "loads"
  | "references"
  | "uses_layout"
  | "runs"
  | "requests";

export type Resolution = "resolved" | "external" | "unresolved";

export interface GraphNode {
  readonly id: string;
  readonly kind: NodeKind;
  readonly name: string;
  readonly path: string;
  readonly start: number;
  readonly end: number;
  /** Digest of the cited lines. It changes only when the cited text changes. */
  readonly digest: string;
  readonly data: Readonly<Record<string, FactValue>>;
}

export interface GraphEdge {
  readonly from: string;
  readonly to: string;
  readonly kind: EdgeKind;
  readonly path: string;
  readonly start: number;
  readonly end: number;
  readonly resolution: Resolution;
  readonly note: string;
}

export interface FileInput {
  readonly path: string;
  readonly blob: string;
  readonly source: string;
  readonly facts: readonly Fact[];
}

export interface Graph {
  readonly namespace: string;
  readonly nodes: ReadonlyMap<string, GraphNode>;
  readonly edges: readonly GraphEdge[];
}

const SCRIPT_SUFFIXES = ["", ".ts", ".tsx", ".js", ".mjs", ".astro", "/index.ts", "/index.js"];

function resolveRelative(from: string, spec: string, known: ReadonlySet<string>): string | null {
  const parts = from.split("/").slice(0, -1);
  for (const part of spec.split("/")) {
    if (part === "." || part === "") continue;
    if (part === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(part);
  }
  const base = parts.join("/");
  for (const suffix of SCRIPT_SUFFIXES) if (known.has(base + suffix)) return base + suffix;
  return null;
}

function joinRoute(prefix: string, path: string): string {
  const joined = `${prefix === "/" ? "" : prefix}${path === "/" ? "" : path}`;
  return joined === "" ? "/" : joined;
}

export function link(namespace: string, input: readonly FileInput[]): Graph {
  const files = [...input].sort((a, b) => (a.path < b.path ? -1 : 1));
  const nodes = new Map<string, GraphNode>();
  const edges = new Map<string, GraphEdge>();
  const known = new Set(files.map((f) => f.path));
  const sources = new Map(files.map((f) => [f.path, f.source]));
  const lineCache = new Map<string, string[]>();
  const spanText = (path: string, start: number, end: number): string => {
    let cached = lineCache.get(path);
    if (!cached) {
      cached = (sources.get(path) ?? "").split("\n");
      lineCache.set(path, cached);
    }
    return cached.slice(start - 1, end).join("\n");
  };
  const id = (kind: NodeKind, path: string, name: string): string =>
    `${namespace}:${kind}:${path}#${name}`;
  const node = (
    kind: NodeKind,
    path: string,
    name: string,
    start: number,
    end: number,
    data: Record<string, FactValue> = {},
    idPath = path,
    idName = name,
  ): string => {
    const key = id(kind, idPath, idName);
    if (!nodes.has(key)) {
      nodes.set(key, {
        id: key,
        kind,
        name,
        path,
        start,
        end,
        digest: sha256(spanText(path, start, end)),
        data,
      });
    }
    return key;
  };
  const edge = (
    from: string,
    to: string,
    kind: EdgeKind,
    path: string,
    at: { start: number; end: number },
    resolution: Resolution = "resolved",
    note = "",
  ): void => {
    const key = [from, to, kind, path, at.start, at.end].join("|");
    if (!edges.has(key)) {
      edges.set(key, { from, to, kind, path, start: at.start, end: at.end, resolution, note });
    }
  };
  const missing = (what: string): string => `${namespace}:unresolved:${what}`;
  const external = (what: string): string => `external:${what}`;

  // Definitions first, so that every later lookup sees the whole revision.
  const tables = new Map<string, string>();
  const events = new Map<string, { id: string; parameters: readonly string[] }[]>();
  const contracts = new Map<string, string>();
  const solFunctions = new Map<string, string[]>();
  const queues = new Map<string, string>();
  const symbolAt = new Map<string, string>();
  const layouts = new Map<string, string>();
  const fileId = (path: string): string => id("file", path, "");

  interface Worker {
    id: string;
    dir: string;
    main: string | null;
    config: FileInput;
  }
  const workers: Worker[] = [];
  const routerPrefix = new Map<string, string[]>();

  for (const file of files) {
    const count = file.source.split("\n").length;
    nodes.set(fileId(file.path), {
      id: fileId(file.path),
      kind: "file",
      name: file.path,
      path: file.path,
      start: 1,
      end: count,
      digest: sha256(file.source),
      data: { blob: file.blob },
    });
    const layout = /(^|\/)_layouts\/([\w-]+)\.html$/.exec(file.path);
    if (layout?.[2] !== undefined) layouts.set(layout[2], fileId(file.path));
    for (const fact of file.facts) {
      const own = (kind: NodeKind, name = fact.name, idName = name): string => {
        const key = node(
          kind,
          file.path,
          name,
          fact.start,
          fact.end,
          { ...fact.data },
          file.path,
          idName,
        );
        edge(fileId(file.path), key, "defines", file.path, fact);
        return key;
      };
      if (fact.kind === "symbol" || fact.kind === "shader_interface") {
        const native = ["python", "rust", "glsl", "wgsl"].includes(text(fact, "language"));
        const name = native
          ? `${text(fact, "language")}:${text(fact, "hostBinding")}:${fact.name}@${fact.start}`
          : fact.name;
        const key = own("symbol", fact.name, name);
        if (!native) symbolAt.set(`${file.path}#${fact.name}`, key);
      }
      if (fact.kind === "sql_table") tables.set(fact.name, own("table"));
      if (fact.kind === "sol_contract") {
        const key = own("contract");
        // A contract declared in a test file never shadows the one in src/.
        if (!contracts.has(fact.name) || file.path.includes("/src/")) contracts.set(fact.name, key);
      }
      if (fact.kind === "sol_function") {
        const isTest = file.facts.some((f) => f.kind === "sol_test" && f.name === fact.name);
        const key = own(isTest ? "test" : "contract_function");
        symbolAt.set(`${file.path}#${fact.name}`, key);
        const inInterface = file.facts.some(
          (f) =>
            f.kind === "sol_contract" &&
            f.name === text(fact, "contract") &&
            text(f, "contractKind") === "interface",
        );
        // An interface only declares a function. Linking to it would hide the implementation.
        if (!file.path.endsWith(".t.sol") && !inInterface) {
          solFunctions.set(text(fact, "own"), [
            ...(solFunctions.get(text(fact, "own")) ?? []),
            key,
          ]);
        }
      }
      if (fact.kind === "sol_event") {
        const key = own("event", `${text(fact, "contract")}.${fact.name}`);
        events.set(fact.name, [
          ...(events.get(fact.name) ?? []),
          { id: key, parameters: list(fact, "parameters") },
        ]);
      }
      if (fact.kind === "workflow") own("workflow");
      if (fact.kind === "workflow_job") own("workflow_job");
      if (fact.kind === "package") own("package");
      if (fact.kind === "worker") {
        const dir = file.path.split("/").slice(0, -1).join("/");
        const main = text(fact, "main");
        workers.push({
          id: own("worker"),
          dir,
          main: main === "" ? null : resolveRelative(file.path, main, known),
          config: file,
        });
      }
    }
  }

  const workerFor = (path: string): Worker | undefined =>
    workers
      .filter((w) => w.main !== null && (w.dir === "" || path.startsWith(`${w.dir}/`)))
      .sort((a, b) => b.dir.length - a.dir.length)[0];

  for (const worker of workers) {
    for (const fact of worker.config.facts) {
      const queue =
        fact.kind === "queue_consumer"
          ? fact.name
          : fact.kind === "worker_binding" && text(fact, "bindingType") === "queues.producers"
            ? text(fact, "resource")
            : "";
      if (queue !== "" && !queues.has(queue)) {
        queues.set(
          queue,
          node("queue", worker.config.path, queue, fact.start, fact.end, {}, "queue"),
        );
      }
    }
  }

  // Router mounts. A route's public path needs the file that mounts it.
  for (const file of files) {
    for (const mount of file.facts.filter((f) => f.kind === "mount")) {
      const target = text(mount, "target");
      const source = file.facts.find(
        (f) => f.kind === "import" && list(f, "names").includes(target),
      );
      const path = source ? resolveRelative(file.path, source.name, known) : null;
      if (path === null) {
        edge(
          fileId(file.path),
          missing(`router ${target}`),
          "mounts",
          file.path,
          mount,
          "unresolved",
          "router import not found",
        );
        continue;
      }
      routerPrefix.set(`${path}#${target}`, [
        ...(routerPrefix.get(`${path}#${target}`) ?? []),
        mount.name,
      ]);
      edge(fileId(file.path), fileId(path), "mounts", file.path, mount, "resolved", mount.name);
    }
  }

  // Routes are registered for the whole revision before any URL is matched against them.
  const routeScopes = new Map<string, Map<string, string>>();
  for (const file of files) {
    const here = fileId(file.path);
    const scopes = new Map<string, string>();
    routeScopes.set(file.path, scopes);
    const worker = workerFor(file.path);
    for (const fact of file.facts.filter((f) => f.kind === "route")) {
      const router = text(fact, "router");
      const method = text(fact, "method");
      const prefixes = routerPrefix.get(`${file.path}#${router}`) ?? [""];
      for (const prefix of prefixes) {
        const name = `${method} ${joinRoute(prefix, fact.name)}`;
        const key = node("route", file.path, name, fact.start, fact.end, {
          middleware: list(fact, "middleware"),
          worker: worker ? (nodes.get(worker.id)?.name ?? "") : "",
        });
        edge(here, key, "defines", file.path, fact);
        if (!scopes.has(`${method} ${fact.name}`)) scopes.set(`${method} ${fact.name}`, key);
        for (const guard of list(fact, "middleware")) {
          const callee = guard.replace(/\(.*$/s, "");
          const target = resolveName(callee, file);
          edge(
            key,
            target ?? missing(callee),
            "guards",
            file.path,
            fact,
            target ? "resolved" : "unresolved",
            guard,
          );
        }
      }
    }
  }

  for (const file of files) {
    const here = fileId(file.path);
    const scopes = routeScopes.get(file.path) ?? new Map<string, string>();
    const worker = workerFor(file.path);
    const scopeId = (fact: Fact): string =>
      fact.scope === null
        ? here
        : (scopes.get(fact.scope) ?? symbolAt.get(`${file.path}#${fact.scope}`) ?? here);

    for (const fact of file.facts) {
      const from = scopeId(fact);
      switch (fact.kind) {
        case "native_unresolved": {
          const rustModule =
            text(fact, "language") === "rust" &&
            text(fact, "kind") === "mod" &&
            text(fact, "reason") === "rust-module-resolution" &&
            fact.scope === null;
          const relative = /(?:^|\/)(?:lib|main|mod)\.rs$/u.test(file.path)
            ? file.path.slice(0, file.path.lastIndexOf("/") + 1)
            : file.path.replace(/\.rs$/u, "/");
          const targets = rustModule
            ? [`${relative}${fact.name}.rs`, `${relative}${fact.name}/mod.rs`].filter((candidate) =>
                known.has(candidate),
              )
            : [];
          const [only] = targets;
          if (only !== undefined && targets.length === 1)
            edge(from, fileId(only), "references", file.path, fact);
          else
            edge(
              from,
              missing(fact.name),
              "references",
              file.path,
              fact,
              "unresolved",
              text(fact, "reason"),
            );
          break;
        }
        case "import": {
          if (text(fact, "language") === "python") {
            const level = Number(fact.data["level"] ?? 0);
            const module = text(fact, "module").replaceAll(".", "/");
            const directory = file.path.split("/").slice(0, -1);
            // Absolute Python modules depend on sys.path. Only explicit package-relative imports are linked.
            const base = [...directory.slice(0, Math.max(0, directory.length + 1 - level)), module]
              .filter(Boolean)
              .join("/");
            const paths = [
              `${base}.py`,
              `${base}.pyi`,
              `${base}/__init__.py`,
              `${base}/__init__.pyi`,
            ];
            if (module === "") {
              for (const name of list(fact, "names")) {
                paths.push(
                  `${base}/${name}.py`,
                  `${base}/${name}.pyi`,
                  `${base}/${name}/__init__.py`,
                );
              }
            }
            const candidates =
              level > 0 && level <= directory.length && fact.data["conditional"] !== true
                ? [...new Set(paths.filter((path) => known.has(path)))]
                : [];
            const [only] = candidates;
            if (only !== undefined && candidates.length === 1) {
              edge(here, fileId(only), "imports", file.path, fact);
            } else {
              edge(
                here,
                missing(fact.name),
                "imports",
                file.path,
                fact,
                "unresolved",
                fact.data["conditional"] === true
                  ? "conditional Python import"
                  : candidates.length > 1
                    ? "ambiguous Python module"
                    : "Python package lookup requires context",
              );
            }
            break;
          }
          const relative = fact.name.startsWith(".");
          const target = relative ? resolveRelative(file.path, fact.name, known) : null;
          if (target !== null) edge(here, fileId(target), "imports", file.path, fact);
          else if (relative) {
            edge(
              here,
              missing(fact.name),
              "imports",
              file.path,
              fact,
              "unresolved",
              "relative import not in this revision",
            );
          } else edge(here, external(fact.name), "imports", file.path, fact, "external");
          break;
        }
        case "call": {
          const target = resolveName(fact.name, file);
          if (target !== null && target !== from) edge(from, target, "calls", file.path, fact);
          break;
        }
        case "sql": {
          const table = tables.get(fact.name);
          const kind = text(fact, "access") === "write" ? "writes" : "reads";
          edge(
            from,
            table ?? missing(`table ${fact.name}`),
            kind,
            file.path,
            fact,
            table ? "resolved" : "unresolved",
            text(fact, "verb"),
          );
          break;
        }
        case "queue_send": {
          const binding = worker?.config.facts.find(
            (f) => f.kind === "worker_binding" && f.name === fact.name,
          );
          const queue = binding ? queues.get(text(binding, "resource")) : undefined;
          edge(
            from,
            queue ?? missing(`queue binding ${fact.name}`),
            "produces",
            file.path,
            fact,
            queue ? "resolved" : "unresolved",
            `${fact.name} type=${text(fact, "messageType") || "(dynamic)"} fields=${list(fact, "keys").join(",")}`,
          );
          break;
        }
        case "message_emit":
        case "message_listen": {
          const name = `${text(fact, "channel")}:${fact.name}`;
          const key = node(
            "message",
            file.path,
            name,
            fact.start,
            fact.end,
            { channel: text(fact, "channel") },
            "message",
          );
          edge(
            from,
            key,
            fact.kind === "message_emit" ? "emits" : "listens",
            file.path,
            fact,
            "resolved",
            `target ${text(fact, "target")}`,
          );
          break;
        }
        case "global_write": {
          const key = node("global", file.path, fact.name, fact.start, fact.end, {}, "global");
          edge(from, key, "assigns", file.path, fact, "resolved", list(fact, "keys").join(","));
          break;
        }
        case "abi_event": {
          const candidates = (events.get(fact.name) ?? []).filter(
            (e) => !nodes.get(e.id)?.path.endsWith(".t.sol"),
          );
          const wanted = list(fact, "parameters").join(",");
          const exact = candidates.filter((c) => c.parameters.join(",") === wanted);
          for (const c of exact)
            edge(from, c.id, "indexes", file.path, fact, "resolved", "event signature matches");
          if (exact.length === 0) {
            const near = candidates
              .map((c) => `${nodes.get(c.id)?.name ?? ""}(${c.parameters.join(",")})`)
              .join("; ");
            edge(
              from,
              missing(`event ${fact.name}(${wanted})`),
              "indexes",
              file.path,
              fact,
              "unresolved",
              near === "" ? "no such event" : `signature differs from ${near}`,
            );
          }
          break;
        }
        case "drizzle_table": {
          const table = tables.get(fact.name);
          edge(
            from,
            table ?? missing(`table ${fact.name}`),
            "mirrors",
            file.path,
            fact,
            table ? "resolved" : "unresolved",
            mirrorNote(fact, table),
          );
          break;
        }
        case "http_call":
          edge(
            from,
            external(`http ${fact.name.slice(0, 160)}`),
            "requests",
            file.path,
            fact,
            "external",
            text(fact, "method"),
          );
          break;
        case "render_url": {
          const target = [...nodes.values()].find(
            (n) => n.kind === "route" && n.name === "ANY /render",
          );
          edge(
            from,
            target?.id ?? missing("route /render"),
            "requests",
            file.path,
            fact,
            target ? "resolved" : "unresolved",
            "host comes from configuration; matched on path only",
          );
          break;
        }
        case "script_src": {
          const local =
            fact.data["relative"] === true ? resolveRelative(file.path, fact.name, known) : null;
          edge(
            here,
            local === null ? external(fact.name) : fileId(local),
            "loads",
            file.path,
            fact,
            local === null ? "external" : "resolved",
          );
          break;
        }
        case "iframe_src":
          edge(
            from,
            external(`iframe ${fact.name.slice(0, 160)}`),
            "embeds",
            file.path,
            fact,
            "external",
            `sandbox="${text(fact, "sandbox")}"`,
          );
          break;
        case "layout_use": {
          const layout = layouts.get(fact.name);
          edge(
            here,
            layout ?? missing(`layout ${fact.name}`),
            "uses_layout",
            file.path,
            fact,
            layout ? "resolved" : "unresolved",
          );
          break;
        }
        case "include_use": {
          const target = [...known].find((p) => p.endsWith(`_includes/${fact.name}`));
          edge(
            here,
            target === undefined ? missing(`include ${fact.name}`) : fileId(target),
            "loads",
            file.path,
            fact,
            target === undefined ? "unresolved" : "resolved",
          );
          break;
        }
        case "workflow_trigger": {
          const flow = file.facts.find((f) => f.kind === "workflow");
          if (flow)
            edge(
              external(`github event ${fact.name}`),
              id("workflow", file.path, flow.name),
              "triggers",
              file.path,
              fact,
              "external",
              text(fact, "filter"),
            );
          break;
        }
        case "workflow_job": {
          const flow = file.facts.find((f) => f.kind === "workflow");
          if (flow)
            edge(
              id("workflow", file.path, flow.name),
              id("workflow_job", file.path, fact.name),
              "runs",
              file.path,
              fact,
            );
          break;
        }
        case "workflow_step": {
          const uses = text(fact, "uses");
          const job = id("workflow_job", file.path, fact.scope ?? "");
          if (uses !== "")
            edge(job, external(`action ${uses}`), "runs", file.path, fact, "external");
          for (const m of text(fact, "run").matchAll(/\bnode\s+([\w./-]+\.m?js)/g)) {
            // Template workflows run from the artist repository root, not from this repository.
            const root = file.path.replace(/\.github\/workflows\/[^/]+$/, "");
            const script = `${root}${m[1] ?? ""}`;
            edge(
              job,
              known.has(script) ? fileId(script) : missing(m[1] ?? ""),
              "runs",
              file.path,
              fact,
              known.has(script) ? "resolved" : "unresolved",
            );
          }
          break;
        }
        case "sol_contract":
          for (const base of list(fact, "bases")) {
            const target = contracts.get(base);
            edge(
              id("contract", file.path, fact.name),
              target ?? external(`contract ${base}`),
              "imports",
              file.path,
              fact,
              target ? "resolved" : "external",
              "inherits",
            );
          }
          break;
        case "sol_emit": {
          const target = (events.get(fact.name) ?? []).find(
            (e) => nodes.get(e.id)?.name === `${text(fact, "contract")}.${fact.name}`,
          );
          edge(
            from,
            target?.id ?? missing(`event ${fact.name}`),
            "emits",
            file.path,
            fact,
            target ? "resolved" : "unresolved",
          );
          break;
        }
        case "sol_call": {
          const targets = solFunctions.get(fact.name) ?? [];
          const isTest = fact.scope !== null && nodes.get(from)?.kind === "test";
          const [only] = targets;
          // Two contracts can share a function name. Without types the call stays unresolved.
          if (targets.length === 1 && only !== undefined && only !== from) {
            edge(from, only, isTest ? "tests" : "calls", file.path, fact);
          } else if (targets.length > 1) {
            edge(
              from,
              missing(`function ${fact.name}`),
              isTest ? "tests" : "calls",
              file.path,
              fact,
              "unresolved",
              `${targets.length} contracts define ${fact.name}`,
            );
          }
          break;
        }
        default:
          break;
      }
    }
  }

  for (const worker of workers) {
    const main = worker.main;
    for (const fact of worker.config.facts.filter((f) => f.kind === "queue_consumer")) {
      const handler = main === null ? undefined : symbolAt.get(`${main}#default.queue`);
      const queue = queues.get(fact.name);
      if (queue !== undefined) {
        edge(
          handler ?? worker.id,
          queue,
          "consumes",
          worker.config.path,
          fact,
          handler ? "resolved" : "unresolved",
          handler
            ? `max_retries=${text(fact, "maxRetries")} dlq=${text(fact, "deadLetterQueue")}`
            : "no queue handler exported by main",
        );
      }
    }
    if (main !== null)
      edge(worker.id, fileId(main), "runs", worker.config.path, {
        start: 1,
        end: nodes.get(worker.id)?.end ?? 1,
      });
  }

  function resolveName(name: string, file: FileInput): string | null {
    const [head = name] = name.split(".");
    const local = symbolAt.get(`${file.path}#${head}`);
    if (local !== undefined) return local;
    for (const fact of file.facts) {
      if (
        fact.kind !== "import" ||
        text(fact, "language") === "python" ||
        !fact.name.startsWith(".")
      )
        continue;
      for (const entry of list(fact, "names")) {
        const [imported = "", alias = imported] = entry.split(" as ");
        if (alias !== head) continue;
        const target = resolveRelative(file.path, fact.name, known);
        return target === null ? null : (symbolAt.get(`${target}#${imported}`) ?? null);
      }
    }
    return null;
  }

  function mirrorNote(fact: Fact, table: string | undefined): string {
    if (table === undefined) return "no migration creates this table";
    const sql = nodes.get(table)?.data["members"];
    const inSql = new Map(
      (Array.isArray(sql) ? sql : [])
        .filter(
          (m): m is { name: string; optional: boolean; type: string; line: number } =>
            typeof m === "object",
        )
        .map((m) => [m.name, m]),
    );
    const problems: string[] = [];
    const seen = new Set<string>();
    for (const column of members(fact)) {
      seen.add(column.name);
      const other = inSql.get(column.name);
      if (!other) problems.push(`${column.name} missing in SQL`);
      else if (other.type !== column.type) problems.push(`${column.name} type differs`);
      else if (other.optional !== column.optional)
        problems.push(`${column.name} nullability differs`);
    }
    for (const name of inSql.keys())
      if (!seen.has(name)) problems.push(`${name} missing in Drizzle`);
    return problems.length === 0 ? "columns match" : problems.join("; ");
  }

  return {
    namespace,
    nodes: new Map([...nodes].sort(([a], [b]) => (a < b ? -1 : 1))),
    edges: [...edges.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, e]) => e),
  };
}
