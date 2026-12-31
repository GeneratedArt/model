import ts from "typescript";
import { extractShader } from "./extract-shader.ts";
import { FactSink, lineCounter, type FactValue, type Member } from "./facts.ts";

const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "all", "options"]);
const BINDING = /^[A-Z][A-Z0-9_]+$/;
const SQL = /^\s*(SELECT|INSERT|UPDATE|DELETE)\b/i;

interface Context {
  readonly sf: ts.SourceFile;
  readonly lineOf: (offset: number) => number;
  readonly sink: FactSink;
  /** Lines to add so that embedded scripts cite the outer file. */
  readonly lineOffset: number;
  readonly routers: Set<string>;
}

export function extractScript(
  path: string,
  source: string,
  sink: FactSink,
  options: { lineOffset?: number; routers?: Set<string> } = {},
): void {
  const kind = /\.(ts|mts|cts|astro)$/.test(path)
    ? ts.ScriptKind.TS
    : path.endsWith(".tsx")
      ? ts.ScriptKind.TSX
      : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(path, source, ts.ScriptTarget.ES2023, true, kind);
  const ctx: Context = {
    sf,
    lineOf: lineCounter(source),
    sink,
    lineOffset: options.lineOffset ?? 0,
    routers: options.routers ?? new Set(),
  };
  const errors = (sf as unknown as { parseDiagnostics?: readonly ts.Diagnostic[] })
    .parseDiagnostics;
  if (errors !== undefined && errors.length > 0) {
    const first = errors[0];
    const line = ctx.lineOf(first?.start ?? 0) + ctx.lineOffset;
    sink.add("parse_error", path, line, line, null, {
      message: ts.flattenDiagnosticMessageText(first?.messageText ?? "", " "),
      count: errors.length,
    });
  }
  for (const statement of sf.statements) topLevel(statement, ctx);
}

function span(node: ts.Node, ctx: Context): [number, number] {
  const start = ctx.lineOf(node.getStart(ctx.sf));
  const end = ctx.lineOf(node.getEnd());
  return [start + ctx.lineOffset, end + ctx.lineOffset];
}

/** True only when the initializer is plainly not a function, such as a number or an array item. */
function isPlainValue(init: ts.Expression, sf: ts.SourceFile): boolean {
  if (
    ts.isLiteralExpression(init) ||
    ts.isTemplateExpression(init) ||
    ts.isArrayLiteralExpression(init) ||
    ts.isObjectLiteralExpression(init) ||
    ts.isPrefixUnaryExpression(init) ||
    init.kind === ts.SyntaxKind.TrueKeyword ||
    init.kind === ts.SyntaxKind.FalseKeyword ||
    init.kind === ts.SyntaxKind.NullKeyword
  ) {
    return true;
  }
  if (ts.isBinaryExpression(init)) {
    const { kind } = init.operatorToken;
    return kind >= ts.SyntaxKind.LessThanToken && kind <= ts.SyntaxKind.CaretToken;
  }
  if (!ts.isElementAccessExpression(init)) return false;
  // An item of a list of literals declared in the same script.
  const name = init.expression.getText(sf);
  return sf.statements.some(
    (s) =>
      ts.isVariableStatement(s) &&
      (s.declarationList.flags & ts.NodeFlags.Const) !== 0 &&
      s.declarationList.declarations.some(
        (d) =>
          d.name.getText(sf) === name &&
          d.initializer !== undefined &&
          ts.isArrayLiteralExpression(d.initializer) &&
          d.initializer.elements.every((e) => ts.isLiteralExpression(e)),
      ),
  );
}

/**
 * Whether every message reaches `node`: nothing before it branches or leaves, and the same holds
 * for each call up to the worker's `queue` handler. Anything unclear counts as no.
 */
function alwaysReached(node: ts.Node, sf: ts.SourceFile, depth = 0): boolean {
  if (depth > 5) return false;
  let at: ts.Node = node;
  while (!ts.isFunctionLike(at.parent)) {
    const up = at.parent;
    if (ts.isSourceFile(up)) return false;
    if (ts.isBlock(up)) {
      const before = up.statements.slice(0, up.statements.indexOf(at as ts.Statement));
      if (before.some(mayLeave)) return false;
    } else if (
      (ts.isIfStatement(up) && up.expression !== at) ||
      ts.isConditionalExpression(up) ||
      ts.isCaseOrDefaultClause(up) ||
      ts.isCatchClause(up) ||
      (ts.isBinaryExpression(up) &&
        up.right === at &&
        /^(?:&&|\|\||\?\?)$/.test(up.operatorToken.getText(sf)))
    ) {
      return false;
    }
    at = up;
  }
  const owner = at.parent;
  const named =
    ts.isVariableDeclaration(owner.parent) || ts.isPropertyAssignment(owner.parent)
      ? owner.parent.name
      : owner.name;
  const name = named?.getText(sf);
  if (name === undefined) return false;
  if (name === "queue") return true;
  const calls: ts.Node[] = [];
  const find = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && n.expression.getText(sf) === name) calls.push(n);
    ts.forEachChild(n, find);
  };
  find(sf);
  return calls.length > 0 && calls.every((c) => alwaysReached(c, sf, depth + 1));
}

function mayLeave(node: ts.Node): boolean {
  if (ts.isFunctionLike(node)) return false;
  return (
    ts.isReturnStatement(node) ||
    ts.isThrowStatement(node) ||
    ts.isBreakOrContinueStatement(node) ||
    (ts.forEachChild(node, mayLeave) ?? false)
  );
}

function isExported(node: ts.Node): boolean {
  return (
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false)
  );
}

function literal(node: ts.Node | undefined): string | null {
  if (node === undefined) return null;
  return ts.isStringLiteralLike(node) ? node.text : null;
}

/** Template literal with each `${expr}` kept as source text, so nothing dynamic is lost. */
function templateText(node: ts.TemplateExpression, ctx: Context): string {
  return (
    node.head.text +
    node.templateSpans
      .map((s) => `\${${s.expression.getText(ctx.sf).replace(/\s+/g, " ")}}${s.literal.text}`)
      .join("")
  );
}

function topLevel(node: ts.Statement, ctx: Context): void {
  const { sink } = ctx;
  const [start, end] = span(node, ctx);
  const exported = isExported(node);
  const symbol = (name: string, symbolKind: string, notCallable = false): void => {
    sink.add("symbol", name, start, end, null, { symbolKind, exported, notCallable });
  };

  if (ts.isImportDeclaration(node)) {
    const names: string[] = [];
    const clause = node.importClause;
    if (clause?.name) names.push(`default as ${clause.name.text}`);
    const bindings = clause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) names.push(`* as ${bindings.name.text}`);
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        names.push(el.propertyName ? `${el.propertyName.text} as ${el.name.text}` : el.name.text);
      }
    }
    sink.add("import", literal(node.moduleSpecifier) ?? "", start, end, null, { names });
    return;
  }
  if (ts.isExportDeclaration(node)) {
    const from = literal(node.moduleSpecifier);
    if (from !== null) sink.add("import", from, start, end, null, { names: ["*"], reexport: true });
    return;
  }
  if (ts.isInterfaceDeclaration(node)) {
    symbol(node.name.text, "interface");
    recordType(node.name.text, node.members, start, end, ctx);
    return;
  }
  if (ts.isTypeAliasDeclaration(node)) {
    symbol(node.name.text, "type");
    if (ts.isTypeLiteralNode(node.type)) {
      recordType(node.name.text, node.type.members, start, end, ctx);
    } else if (ts.isUnionTypeNode(node.type)) {
      const types = node.type.types.map((t) => t.getText(ctx.sf));
      sink.add("union_type", node.name.text, start, end, null, { types });
    }
    return;
  }
  if (ts.isFunctionDeclaration(node)) {
    const name = node.name?.text ?? "default";
    symbol(name, "function");
    ts.forEachChild(node, (child) => {
      walk(child, name, ctx);
    });
    return;
  }
  if (ts.isClassDeclaration(node)) {
    const name = node.name?.text ?? "default";
    symbol(name, "class");
    ts.forEachChild(node, (child) => {
      walk(child, name, ctx);
    });
    return;
  }
  if (ts.isVariableStatement(node)) {
    for (const decl of node.declarationList.declarations) {
      const name = decl.name.getText(ctx.sf);
      const init = decl.initializer;
      if (init && ts.isNewExpression(init) && init.expression.getText(ctx.sf) === "Hono") {
        ctx.routers.add(name);
        sink.add("router", name, start, end);
      }
      if (
        init &&
        ts.isCallExpression(init) &&
        init.expression.getText(ctx.sf) === "sqliteTable" &&
        init.arguments[1] &&
        ts.isObjectLiteralExpression(init.arguments[1])
      ) {
        drizzle(name, init, init.arguments[1], start, end, ctx);
      }
      symbol(
        name,
        init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) ? "function" : "const",
        init !== undefined && ts.isIdentifier(decl.name) && isPlainValue(init, ctx.sf),
      );
      if (
        init &&
        ts.isIdentifier(decl.name) &&
        (node.declarationList.flags & ts.NodeFlags.Const) !== 0
      ) {
        const [from, to] = span(decl, ctx);
        const value = literalValue(init);
        if (value !== undefined)
          sink.add("constant_value", name, from, to, null, { value, language: "typescript" });
      }
      if (init) {
        embeddedShader(init, name, ctx);
        walk(init, name, ctx);
      }
    }
    return;
  }
  if (ts.isExportAssignment(node) && ts.isObjectLiteralExpression(node.expression)) {
    // Worker module: `export default { fetch, queue, scheduled }`.
    for (const prop of node.expression.properties) {
      const key = prop.name?.getText(ctx.sf);
      if (key === undefined) continue;
      const name = `default.${key}`;
      const [from, to] = span(prop, ctx);
      sink.add("symbol", name, from, to, null, { symbolKind: "handler", exported: true });
      ts.forEachChild(prop, (child) => {
        walk(child, name, ctx);
      });
    }
    return;
  }
  walk(node, null, ctx);
}

function recordType(
  name: string,
  nodes: ts.NodeArray<ts.TypeElement>,
  start: number,
  end: number,
  ctx: Context,
): void {
  const found: Member[] = [];
  let discriminant = "";
  for (const member of nodes) {
    if (!ts.isPropertySignature(member)) continue;
    const key = member.name.getText(ctx.sf);
    const type = member.type?.getText(ctx.sf) ?? "unknown";
    if (key === "type" && member.type && ts.isLiteralTypeNode(member.type)) {
      discriminant = literal(member.type.literal) ?? "";
    }
    found.push({
      name: key,
      optional: member.questionToken !== undefined,
      type,
      line: span(member, ctx)[0],
    });
  }
  ctx.sink.add("record_type", name, start, end, null, { members: found, discriminant });
}

function drizzle(
  name: string,
  call: ts.CallExpression,
  columns: ts.ObjectLiteralExpression,
  start: number,
  end: number,
  ctx: Context,
): void {
  const found: Member[] = [];
  for (const prop of columns.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const source = prop.initializer.getText(ctx.sf);
    const match = /^(text|integer|real|blob)\(\s*["'](\w+)["']/.exec(source);
    if (match?.[1] === undefined || match[2] === undefined) continue;
    found.push({
      name: match[2],
      optional: !/\.notNull\(\)|\.primaryKey\(/.test(source),
      type: match[1].toUpperCase(),
      line: span(prop, ctx)[0],
    });
  }
  ctx.sink.add("drizzle_table", literal(call.arguments[0]) ?? name, start, end, null, {
    members: found,
    variable: name,
  });
}

function sqlFacts(
  sql: string,
  start: number,
  end: number,
  scope: string | null,
  sink: FactSink,
): void {
  const verb = SQL.exec(sql)?.[1]?.toUpperCase();
  if (verb === undefined) return;
  const seen = new Set<string>();
  const emit = (access: string, table: string | undefined): void => {
    if (table === undefined) return;
    const key = `${access}:${table}`;
    if (seen.has(key)) return;
    seen.add(key);
    sink.add("sql", table.toLowerCase(), start, end, scope, {
      access,
      verb,
      statement: sql.replace(/\s+/g, " ").trim(),
    });
  };
  if (verb !== "SELECT") {
    emit("write", /(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM)\s+(\w+)/i.exec(sql)?.[1]);
  }
  for (const m of sql.matchAll(/\b(?:FROM|JOIN)\s+(\w+)/gi)) {
    if (verb === "DELETE" && seen.has(`write:${m[1]?.toLowerCase() ?? ""}`)) continue;
    emit("read", m[1]);
  }
}

function objectKeys(
  node: ts.ObjectLiteralExpression,
  ctx: Context,
): { keys: string[]; open: boolean } {
  const keys: string[] = [];
  let open = false;
  for (const prop of node.properties) {
    if (ts.isSpreadAssignment(prop)) open = true;
    else keys.push(prop.name.getText(ctx.sf).replace(/^["']|["']$/g, ""));
  }
  return { keys, open };
}

function property(node: ts.ObjectLiteralExpression, key: string): ts.Expression | undefined {
  for (const prop of node.properties) {
    if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && prop.name.text === key) {
      return prop.initializer;
    }
  }
  return undefined;
}

function walk(node: ts.Node, scope: string | null, ctx: Context): void {
  const { sink, sf } = ctx;
  const [start, end] = span(node, ctx);

  if (ts.isCallExpression(node) && callFacts(node, scope, start, end, ctx)) return;

  if (ts.isPropertyAccessExpression(node) && BINDING.test(node.name.text)) {
    const owner = node.expression.getText(sf);
    if (owner === "env" || owner.endsWith(".env")) {
      sink.add("binding_use", node.name.text, start, end, scope);
    }
  }
  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    ts.isPropertyAccessExpression(node.left) &&
    /^(window|self|globalThis)$/.test(node.left.expression.getText(sf))
  ) {
    const keys = ts.isObjectLiteralExpression(node.right) ? objectKeys(node.right, ctx).keys : [];
    sink.add("global_write", node.left.name.text, start, end, scope, { keys });
  }
  if (
    ts.isBinaryExpression(node) &&
    /^[!=]==?$/.test(node.operatorToken.getText(sf)) &&
    node.left.getText(sf).endsWith(".pathname")
  ) {
    const path = literal(node.right);
    if (path !== null) {
      sink.add("route", path, start, end, scope, {
        method: "ANY",
        router: "pathname",
        middleware: [],
      });
    }
  }
  if (ts.isIfStatement(node)) guardFacts(node, scope, ctx);
  if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
    stringFacts(node, scope, start, end, ctx);
  }
  ts.forEachChild(node, (child) => {
    walk(child, scope, ctx);
  });
}

function literalValue(node: ts.Expression): string | number | boolean | undefined {
  if (ts.isNumericLiteral(node)) {
    const n = Number(node.text);
    return Number.isSafeInteger(n) ? n : undefined;
  }
  if (ts.isStringLiteral(node))
    return node.text.length <= 160 && !/\p{C}/u.test(node.text) ? node.text : undefined;
  if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) {
    return node.kind === ts.SyntaxKind.TrueKeyword;
  }
  return undefined;
}

function embeddedShader(init: ts.Expression, binding: string, ctx: Context): void {
  const tagged =
    ts.isTaggedTemplateExpression(init) && ts.isIdentifier(init.tag) ? init.tag.text : null;
  const stage = /vertexShader$/iu.test(binding)
    ? "vertex"
    : /fragmentShader$/iu.test(binding)
      ? "fragment"
      : /computeShader$/iu.test(binding)
        ? "compute"
        : null;
  const dialect = tagged === "wgsl" || tagged === "glsl" ? tagged : stage === null ? null : "glsl";
  if (dialect === null) return;
  const candidate = ts.isTaggedTemplateExpression(init) ? init.template : init;
  if (!ts.isNoSubstitutionTemplateLiteral(candidate) && !ts.isTemplateExpression(candidate)) return;
  const [start, end] = span(candidate, ctx);
  const scope = { language: dialect, hostBinding: binding };
  const raw = candidate.getText(ctx.sf).slice(1, -1);
  if (!ts.isNoSubstitutionTemplateLiteral(candidate) || raw.includes(String.fromCharCode(92))) {
    ctx.sink.add("native_unresolved", binding, start, end, binding, {
      ...scope,
      reason: "dynamic-shader",
    });
    return;
  }
  try {
    extractShader(raw, dialect, ctx.sink, {
      lineOffset: start - 1,
      hostBinding: binding,
      ...(stage === null ? {} : { stage }),
    });
  } catch {
    ctx.sink.add("parse_error", binding, start, start, binding, {
      ...scope,
      message: "embedded_shader_syntax",
      count: 1,
    });
  }
}

function stringFacts(
  node: ts.StringLiteralLike | ts.TemplateExpression,
  scope: string | null,
  start: number,
  end: number,
  ctx: Context,
): void {
  const value = ts.isTemplateExpression(node) ? templateText(node, ctx) : node.text;
  sqlFacts(value, start, end, scope, ctx.sink);
  if (/\/index\.html$/.test(value) && value.includes("${")) {
    ctx.sink.add("upstream_document", value, start, end, scope);
  }
  if (/\/render\?/.test(value)) ctx.sink.add("render_url", value, start, end, scope);
  if (ts.isTemplateExpression(node) && /<script[\s>]/i.test(value)) embedded(node, ctx);
}

/**
 * A script inside a template literal, such as the renderer's injected SDK. Substitutions become
 * same-length placeholders so every line number still points at the real file.
 */
function embedded(node: ts.TemplateExpression, ctx: Context): void {
  let source = node.getText(ctx.sf);
  for (const part of [...node.templateSpans].reverse()) {
    const from = part.expression.getStart(ctx.sf) - 2 - node.getStart(ctx.sf);
    const to = part.literal.getStart(ctx.sf) + 1 - node.getStart(ctx.sf);
    source = `${source.slice(0, from)}${"0".padEnd(to - from, " ")}${source.slice(to)}`;
  }
  const open = /<script[^>]*>/i.exec(source);
  const close = source.toLowerCase().lastIndexOf("</script>");
  if (!open || close < 0) return;
  const bodyStart = open.index + open[0].length;
  const before = source.slice(0, bodyStart).split("\n").length - 1;
  const [first] = span(node, ctx);
  extractScript("embedded.js", source.slice(bodyStart, close), ctx.sink, {
    lineOffset: first - 1 + before,
  });
}

function guardFacts(node: ts.IfStatement, scope: string | null, ctx: Context): void {
  const thrown = ts.isThrowStatement(node.thenStatement)
    ? node.thenStatement
    : ts.isBlock(node.thenStatement)
      ? node.thenStatement.statements.find(ts.isThrowStatement)
      : undefined;
  if (thrown === undefined || !ts.isPrefixUnaryExpression(node.expression)) return;
  if (node.expression.operator !== ts.SyntaxKind.ExclamationToken) return;
  const operand = node.expression.operand.getText(ctx.sf);
  if (!/^\w+$/.test(operand)) return;
  // Follow the guarded local back to the message fields it was read from.
  const fields = new Set<string>();
  const search = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && n.name.getText(ctx.sf) === operand && n.initializer) {
      const collect = (m: ts.Node): void => {
        if (ts.isPropertyAccessExpression(m)) fields.add(m.name.text);
        ts.forEachChild(m, collect);
      };
      collect(n.initializer);
    }
    ts.forEachChild(n, search);
  };
  let owner: ts.Node = node;
  while (!ts.isSourceFile(owner.parent) && !ts.isFunctionLike(owner)) owner = owner.parent;
  search(owner);
  const [start, end] = span(node, ctx);
  ctx.sink.add("guard_throw", operand, start, end, scope, {
    fields: [...fields].filter((f) => f !== "type"),
    message: thrown.expression.getText(ctx.sf),
    always: alwaysReached(node, ctx.sf),
  });
}

/** Returns true when the call was fully handled and must not be descended into again. */
function callFacts(
  node: ts.CallExpression,
  scope: string | null,
  start: number,
  end: number,
  ctx: Context,
): boolean {
  const { sink, sf } = ctx;
  const callee = node.expression;
  const first = node.arguments[0];
  const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : callee.getText(sf);
  const owner = ts.isPropertyAccessExpression(callee) ? callee.expression.getText(sf) : "";

  if (ctx.routers.has(owner)) {
    const path = literal(first);
    if (HTTP_METHODS.has(name) && path !== null) {
      const middleware = node.arguments.slice(1, -1).map((a) => a.getText(sf));
      const label = `${name.toUpperCase()} ${path}`;
      sink.add("route", path, start, end, scope, {
        method: name.toUpperCase(),
        router: owner,
        middleware,
      });
      for (const arg of node.arguments.slice(1)) walk(arg, label, ctx);
      return true;
    }
    if (name === "route" && path !== null) {
      sink.add("mount", path, start, end, scope, {
        router: owner,
        target: node.arguments[1]?.getText(sf) ?? "",
      });
    }
    if (name === "use") {
      const handler = node.arguments.at(-1);
      const label =
        handler && ts.isCallExpression(handler)
          ? handler.expression.getText(sf)
          : (handler?.getText(sf) ?? "");
      sink.add("middleware", label.slice(0, 80), start, end, scope, {
        pattern: path ?? "*",
        router: owner,
      });
    }
  }
  if (name === "send" && first && BINDING.test(owner.split(".").at(-1) ?? "")) {
    const binding = owner.split(".").at(-1) ?? "";
    if (ts.isObjectLiteralExpression(first)) {
      const { keys, open } = objectKeys(first, ctx);
      sink.add("queue_send", binding, start, end, scope, {
        keys,
        open,
        messageType: literal(property(first, "type")) ?? "",
      });
    } else {
      sink.add("queue_send", binding, start, end, scope, { keys: [], open: true, messageType: "" });
    }
  }
  if (name === "postMessage") {
    const type =
      first && ts.isObjectLiteralExpression(first) ? literal(property(first, "type")) : null;
    sink.add("message_emit", type ?? "(dynamic)", start, end, scope, {
      channel: "message",
      target: owner,
    });
  }
  if (name === "dispatchEvent" && first && ts.isNewExpression(first)) {
    sink.add("message_emit", literal(first.arguments?.[0]) ?? "(dynamic)", start, end, scope, {
      channel: "event",
      target: owner,
    });
  }
  if (name === "addEventListener") {
    const event = literal(first) ?? "(dynamic)";
    if (event === "message") {
      const body = node.arguments[1]?.getText(sf) ?? "";
      for (const m of body.matchAll(/\.type\s*===?\s*["']([^"']+)["']/g)) {
        sink.add("message_listen", m[1] ?? "", start, end, scope, {
          channel: "message",
          target: owner,
        });
      }
    } else {
      sink.add("message_listen", event, start, end, scope, { channel: "event", target: owner });
    }
  }
  if (name === "setTimeout" && first && /^resolve$/.test(first.getText(sf))) {
    // A promise that resolves on a timer turns "never signalled" into success.
    sink.add("timer_fallback", node.arguments[1]?.getText(sf) ?? "", start, end, scope);
  }
  if (
    name === "test" &&
    ts.isPropertyAccessExpression(callee) &&
    ts.isRegularExpressionLiteral(callee.expression)
  ) {
    sink.add("validator", first?.getText(sf) ?? "", start, end, scope, { pattern: owner });
  }
  if (name === "parseAbiItem") {
    const abi = literal(first);
    const event = abi === null ? null : /^event\s+(\w+)\(([^)]*)\)/.exec(abi);
    if (event?.[1] !== undefined) {
      sink.add("abi_event", event[1], start, end, scope, { parameters: abiTypes(event[2] ?? "") });
    }
  }
  if (name === "fetch" && owner === "") {
    const url =
      first && ts.isTemplateExpression(first)
        ? templateText(first, ctx)
        : (first?.getText(sf) ?? "");
    const method =
      node.arguments[1] && ts.isObjectLiteralExpression(node.arguments[1])
        ? (literal(property(node.arguments[1], "method")) ?? "GET")
        : "GET";
    sink.add("http_call", url, start, end, scope, { method });
  }
  if (name === "goto" && owner !== "") {
    // `page.goto` resolves for HTTP errors too, so record whether the response is looked at.
    const parent = ts.isAwaitExpression(node.parent) ? node.parent.parent : node.parent;
    sink.add("browser_navigation", first?.getText(sf) ?? "", start, end, scope, {
      responseUsed: !ts.isExpressionStatement(parent),
      frame: "top-level",
    });
  }
  if (/^[\w$.]+$/.test(callee.getText(sf))) {
    sink.add("call", callee.getText(sf), start, end, scope);
  }
  return false;
}

export function abiTypes(parameters: string): FactValue & readonly string[] {
  return parameters
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const parts = p.split(/\s+/);
      return parts.includes("indexed") ? `${parts[0] ?? ""} indexed` : (parts[0] ?? "");
    });
}
