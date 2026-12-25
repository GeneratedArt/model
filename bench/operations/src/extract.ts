import ts from "typescript";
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
  /** `app.use` calls of the entry file in order: line and first line of text. */
  middleware: string[];
  /** `notFound` and `onError` in the entry file. They can answer any request, so a person reads them. */
  fallbacks: { file: string; line: number }[];
}

const VERBS = new Set(["get", "post", "put", "patch", "delete", "options", "head"]);
/** Calls on the app that add no route. */
const SETUP = new Set(["notFound", "onError"]);

interface Call {
  method: string;
  args: readonly ts.Expression[];
  line: number;
  text: string;
}
interface Module {
  calls: Call[];
  /** Named relative imports: local name to exported name and module. */
  imports: Map<string, { name: string; from: string }>;
  /** Lines where each imported name is used. */
  uses: Map<string, number[]>;
}

/**
 * Finds every use of one app in the syntax tree. The accepted form is narrow: a
 * top-level `const app = new Hono()` and top-level `app.method(...)` statements.
 * Each other use of the name is reported, because it could register a route.
 */
function readModule(
  file: string,
  text: string,
  app: string,
  entry: boolean,
  flag: (line: number, why: string) => void,
): Module {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const lineOf = (node: ts.Node) =>
    source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const out: Module = { calls: [], imports: new Map(), uses: new Map() };
  // The list of syntax errors is not in the public type.
  const { parseDiagnostics } = source as unknown as { parseDiagnostics: unknown[] };
  if (parseDiagnostics.length > 0) flag(0, "file does not parse");
  let declared = 0;
  let exported = 0;

  /** `const app = new Hono()` at the top level, without options. */
  const isDeclaration = (name: ts.Node): boolean => {
    const d = name.parent;
    return (
      ts.isVariableDeclaration(d) &&
      d.name === name &&
      d.initializer !== undefined &&
      ts.isNewExpression(d.initializer) &&
      d.initializer.expression.getText(source) === "Hono" &&
      (d.initializer.arguments?.length ?? 0) === 0 &&
      (d.parent.flags & ts.NodeFlags.Const) !== 0 &&
      d.parent.parent.parent === source
    );
  };
  const callOf = (name: ts.Node): Call | null => {
    const access = name.parent;
    if (!ts.isPropertyAccessExpression(access) || access.expression !== name) return null;
    const call = access.parent;
    if (access.questionDotToken || !ts.isCallExpression(call) || call.expression !== access)
      return null;
    if (call.questionDotToken || !ts.isExpressionStatement(call.parent)) return null;
    if (call.parent.parent !== source) return null;
    const line = lineOf(access.name);
    const first = call.parent.getText(source).split("\n")[0] ?? "";
    return { method: access.name.text, args: call.arguments, line, text: `${line} ${first}` };
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const from = ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : "";
      const names = node.importClause?.namedBindings;
      if (/^hono(?:$|\/tiny$|\/quick$)/.test(from) && !(names && ts.isNamedImports(names)))
        flag(lineOf(node), "Hono is not imported by name");
      if (names && ts.isNamedImports(names))
        for (const e of names.elements) {
          const name = (e.propertyName ?? e.name).text;
          if ([...out.imports.values()].some((i) => i.from === from && i.name === name))
            flag(lineOf(e), "imported twice");
          if (from.startsWith(".")) out.imports.set(e.name.text, { name, from });
          if (name === "Hono" && e.name.text !== "Hono") flag(lineOf(e), "Hono has another name");
          if (e.name.text === "Hono" && from !== "hono")
            flag(lineOf(e), "Hono from another module");
          if (e.name.text === app) flag(lineOf(e), "app is imported");
        }
      return;
    }
    if (ts.isExportAssignment(node))
      if (ts.isIdentifier(node.expression) && node.expression.text === app) exported++;
    if (ts.isStringLiteralLike(node) && node.text === "Hono")
      flag(lineOf(node), "another Hono app");
    if (ts.isIdentifier(node)) {
      const parent = node.parent;
      const isMember = ts.isPropertyAccessExpression(parent) && parent.name === node;
      const isKey = ts.isPropertyAssignment(parent) && parent.name === node;
      if (node.text === app && !isMember && !isKey) {
        const call = callOf(node);
        if (isDeclaration(node)) declared++;
        else if (call) out.calls.push(call);
        else if (!ts.isExportAssignment(parent)) flag(lineOf(node), "app used in an unknown way");
      } else if (node.text === "Hono" && !isMember && !isKey) {
        const isApp =
          ts.isNewExpression(parent) &&
          ts.isVariableDeclaration(parent.parent) &&
          ts.isIdentifier(parent.parent.name) &&
          parent.parent.name.text === app;
        if (!isApp) flag(lineOf(node), "another Hono app");
      } else if (node.text === "Hono" && isMember) flag(lineOf(node), "another Hono app");
      else if (out.imports.has(node.text) && !isMember && !isKey)
        out.uses.set(node.text, [...(out.uses.get(node.text) ?? []), lineOf(node)]);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (entry && exported !== 1) flag(0, "the app is not the default export");
  if (declared !== 1) flag(0, "app is not declared here");
  return out;
}

const literal = (node: ts.Expression | undefined): string | null =>
  node && ts.isStringLiteralLike(node) ? node.text : null;

/** The file that a relative import names, without its ending. */
const target = (file: string, from: string): string => {
  const { pathname } = new URL(from, `file:///${file}`);
  // A stray `%` is no escape. Such text names no module here.
  const path = /%(?![0-9a-f]{2})/i.test(pathname)
    ? pathname
    : pathname.replace(/%([0-9a-f]{2})/gi, (_, hex: string) =>
        String.fromCharCode(parseInt(hex, 16)),
      );
  return path
    .replace(/\/{2,}/g, "/")
    .slice(1)
    .replace(/\.[cm]?[jt]s$/, "");
};

/** Lines that name one of the modules, and lines that import something not written out. */
function mentions(file: string, text: string, modules: ReadonlySet<string>) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const found: { line: number; module: string | null }[] = [];
  const visit = (node: ts.Node): void => {
    // Types are gone before the program runs.
    if (ts.isImportTypeNode(node)) return;
    if (
      ts.isImportDeclaration(node) &&
      node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword
    )
      return;
    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    if (ts.isStringLiteralLike(node) && /^\.\.?(?:\/|$)/.test(node.text)) {
      const module = target(file, node.text);
      if (modules.has(module)) found.push({ line, module });
    }
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    )
      if (literal(node.arguments[0]) === null) found.push({ line, module: null });
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/**
 * Reads Hono registrations from source text without running it. `entry` is the
 * file with the mounts, and `files` maps every path to its text.
 */
export function extractRoutes(entry: string, files: ReadonlyMap<string, string>): Extraction {
  const out: Extraction = { routes: [], unresolved: [], middleware: [], fallbacks: [] };
  const mounted = new Set<string>();
  const read = (file: string, app: string, prefix: string | null): void => {
    const flag = (line: number, why: string) => out.unresolved.push({ file, line, why });
    const text = files.get(file);
    if (text === undefined) {
      flag(0, "file missing");
      return;
    }
    const { calls, imports, uses } = readModule(file, text, app, prefix === null, flag);
    const mounts = new Map<string, number>();
    for (const { method, args, line, text: shown } of calls) {
      if (SETUP.has(method)) {
        if (prefix === null) out.fallbacks.push({ file, line });
        else flag(line, `${method} in a mounted module`);
        continue;
      }
      if (prefix === null && method === "use") {
        out.middleware.push(shown);
        continue;
      }
      if (prefix === null && method === "route") {
        const at = literal(args[0]);
        const name = args[1] && ts.isIdentifier(args[1]) ? args[1].text : "";
        const from = imports.get(name);
        if (at === null || args.length !== 2) flag(line, "mount is not a literal");
        else if (!from) flag(line, "mounted module not found");
        else {
          mounts.set(name, (mounts.get(name) ?? 0) + 1);
          const module = target(file, from.from);
          mounted.add(module);
          read(`${module}.ts`, from.name, at);
        }
        continue;
      }
      if (!VERBS.has(method)) {
        flag(line, `${method} registration`);
        continue;
      }
      const path = literal(args[0]);
      const handler = args.at(-1);
      if (path === null) flag(line, "path is not a literal");
      else if (args.length < 2 || !handler || !ts.isArrowFunction(handler))
        flag(line, "handler not recognised");
      else {
        const guard = guardOf(args.slice(1, -1));
        if (guard === null) flag(line, "guard not recognised");
        else {
          const local = path === "/" && prefix !== null ? "" : path;
          const route = `${method.toUpperCase()} ${prefix ?? ""}${local}`;
          out.routes.push({ route, guard, file, line });
        }
      }
    }
    // The entry could add a route to a mounted app, so each use has to be a mount.
    for (const [name, count] of mounts) {
      const lines = uses.get(name) ?? [];
      if (lines.length !== count) flag(lines.at(-1) ?? 0, "a mounted app has another use");
    }
  };
  read(entry, "app", null);
  // A second import of a mounted module, anywhere, could add a route that nobody sees here.
  const seen = new Set<string>();
  for (const [file, text] of files) {
    if (!/\.[cm]?[jt]sx?$/.test(file)) continue;
    for (const { line, module } of mentions(file, text, mounted)) {
      if (module === null) out.unresolved.push({ file, line, why: "import is not a literal" });
      else if (file !== entry || seen.has(module))
        out.unresolved.push({ file, line, why: "a mounted module is imported again" });
      else seen.add(module);
    }
  }
  return out;
}

function guardOf(guards: readonly ts.Expression[]): string | null {
  const [guard, ...more] = guards;
  if (!guard) return "anonymous";
  if (more.length > 0) return null;
  if (ts.isIdentifier(guard))
    return guard.text === "requireAuth"
      ? "session"
      : guard.text === "requireInternal"
        ? "internal"
        : null;
  if (!ts.isCallExpression(guard) || guard.arguments.length !== 1) return null;
  const role = literal(guard.arguments[0]);
  const named = ts.isIdentifier(guard.expression) && guard.expression.text === "requireRole";
  return named && role !== null && /^\w+$/.test(role) ? `role:${role}` : null;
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
  if (JSON.stringify(found.middleware) !== JSON.stringify(matrix.middleware))
    problems.push("middleware changed");
  for (const route of inSource.keys()) problems.push(`not reviewed: ${route}`);
  return problems;
}
