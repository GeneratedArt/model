import type { Matrix } from "./matrix.ts";

export interface ExtractedRoute {
  route: string;
  guard: string;
  file: string;
  line: number;
}
export interface Extraction {
  routes: ExtractedRoute[];
  /** Registrations that this reader cannot turn into a route. They are never dropped. */
  unresolved: { file: string; line: number; why: string }[];
}

const VERBS = "get|post|put|patch|delete|options|head";

/**
 * Reads Hono registrations from source text without running it. `entry` is the
 * file with the mounts, and `files` maps every path to its text.
 */
export function extractRoutes(entry: string, files: ReadonlyMap<string, string>): Extraction {
  const out: Extraction = { routes: [], unresolved: [] };
  const root = files.get(entry);
  if (root === undefined) {
    out.unresolved.push({ file: entry, line: 0, why: "entry file missing" });
    return out;
  }
  const read = (file: string, text: string, app: string, prefix: string) => {
    const call = new RegExp(
      `\\b${app}\\s*\\.\\s*(${VERBS}|all|on|route|mount|basePath)\\s*\\(`,
      "g",
    );
    for (const m of text.matchAll(call)) {
      const line = text.slice(0, m.index).split("\n").length;
      const rest = text.slice(m.index + m[0].length);
      const verb = m[1] ?? "";
      const flag = (why: string) => out.unresolved.push({ file, line, why });
      const path = /^\s*"([^"]*)"\s*,\s*/.exec(rest);
      if (verb === "route" && app === "app") {
        const target = /^\s*"([^"]*)"\s*,\s*(\w+)\s*\)/.exec(rest);
        if (!target) flag("mount is not a literal");
        continue;
      }
      if (!new RegExp(`^(?:${VERBS})$`).test(verb)) flag(`${verb} registration`);
      else if (!path) flag("path is not a literal");
      else {
        const guards = /^((?:require\w+(?:\("\w+"\))?\s*,\s*)*)(?:async\s*)?\(/.exec(
          rest.slice(path[0].length),
        );
        if (!guards) {
          flag("handler or guard not recognised");
          continue;
        }
        const guard = guardOf(guards[1] ?? "");
        if (guard === null) flag("guard not recognised");
        else {
          const local = path[1] === "/" && prefix !== "" ? "" : (path[1] ?? "");
          out.routes.push({ route: `${verb.toUpperCase()} ${prefix}${local}`, guard, file, line });
        }
      }
    }
  };
  read(entry, root, "app", "");
  const imports = new Map(
    [...root.matchAll(/import\s*\{\s*(\w+)\s*\}\s*from\s*"(\.[^"]+)"/g)].map((m) => [m[1], m[2]]),
  );
  for (const m of root.matchAll(/\bapp\.route\(\s*"([^"]*)"\s*,\s*(\w+)\s*\)/g)) {
    const [, prefix = "", name = ""] = m;
    const line = root.slice(0, m.index).split("\n").length;
    const from = imports.get(name);
    const file = from && new URL(`${from}.ts`, `file:///${entry}`).pathname.slice(1);
    const text = file === undefined ? undefined : files.get(file);
    if (file === undefined || text === undefined)
      out.unresolved.push({ file: entry, line, why: "mounted module not found" });
    else read(file, text, name, prefix);
  }
  return out;
}

function guardOf(text: string): string | null {
  const parts = text
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return "anonymous";
  if (parts.length > 1) return null;
  if (parts[0] === "requireAuth") return "session";
  if (parts[0] === "requireInternal") return "internal";
  const role = /^requireRole\("(\w+)"\)$/.exec(parts[0] ?? "")?.[1];
  return role ? `role:${role}` : null;
}

/** Every difference between the reviewed table and the source. */
export function compareWithMatrix(matrix: Matrix, found: Extraction): string[] {
  const problems = found.unresolved.map((u) => `unresolved ${u.file}:${u.line} ${u.why}`);
  const inSource = new Map(found.routes.map((r) => [r.route, r]));
  if (inSource.size !== found.routes.length) problems.push("a route is registered twice");
  for (const row of matrix.routes) {
    const r = inSource.get(row.route);
    if (!r) problems.push(`missing in source: ${row.route}`);
    else if (r.guard !== row.guard) problems.push(`guard changed: ${row.route}`);
    else if (r.file !== row.file || r.line !== row.line) problems.push(`moved: ${row.route}`);
    inSource.delete(row.route);
  }
  for (const route of inSource.keys()) problems.push(`not reviewed: ${route}`);
  return problems;
}
