import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isPlainObject, isSafeRelativePath, structuredDigest } from "@generatedart/contracts";
import { list, members, text, type GraphStore } from "@generatedart/repo-graph";

const worker = fileURLToPath(new URL("../../../native/python/facts/worker.py", import.meta.url));
const KINDS = [
  "symbol",
  "binding",
  "route",
  "column",
  "workflow",
  "constant",
  "arithmetic",
] as const;
const OPS = ["add", "subtract", "multiply", "divide-exact"] as const;
type Kind = (typeof KINDS)[number];
type Operator = (typeof OPS)[number];

export interface FactQuery {
  readonly kind: Kind;
  readonly name: string;
  readonly path?: string;
  readonly language?: string;
  readonly method?: string;
  readonly operator?: Operator;
  readonly operands?: readonly string[];
}

type Value = string | number | boolean | readonly string[] | null;
interface Row {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly start: number;
  readonly end: number;
  readonly language: string;
  readonly method: string | null;
  readonly value: Value;
}

export function parseFactQuery(input: unknown): FactQuery {
  if (
    !isPlainObject(input) ||
    Object.keys(input).some(
      (k) => !["kind", "name", "path", "language", "method", "operator", "operands"].includes(k),
    ) ||
    !KINDS.includes(input["kind"] as Kind) ||
    typeof input["name"] !== "string" ||
    input["name"].length < 1 ||
    input["name"].length > 160 ||
    /\p{C}/u.test(input["name"]) ||
    (input["path"] !== undefined &&
      (typeof input["path"] !== "string" || !isSafeRelativePath(input["path"]))) ||
    (input["language"] !== undefined &&
      (typeof input["language"] !== "string" ||
        ![
          "typescript",
          "javascript",
          "python",
          "rust",
          "wgsl",
          "glsl",
          "sql",
          "yaml",
          "toml",
        ].includes(input["language"]))) ||
    (input["method"] !== undefined &&
      (input["kind"] !== "route" ||
        typeof input["method"] !== "string" ||
        !/^[A-Z]{3,8}$/u.test(input["method"]))) ||
    (input["kind"] === "arithmetic"
      ? !OPS.includes(input["operator"] as Operator) ||
        !Array.isArray(input["operands"]) ||
        input["operands"].length !== 2 ||
        input["operands"].some(
          (v: unknown) => typeof v !== "string" || !/^[A-Za-z_][\w]{0,80}$/u.test(v),
        )
      : input["operator"] !== undefined || input["operands"] !== undefined)
  )
    throw new Error("invalid_fact_query");
  return input as unknown as FactQuery;
}

/** Recognize explicit source questions. A recognized but unsupported value must abstain. */
export function engineeringFactQuery(question: string): FactQuery | null {
  const subject = question.trim().replace(/\?$/u, "").trim();
  const qualified = /^(.*?) in `([^`]+)`$/iu.exec(subject);
  const scope = qualified?.[2];
  const text = qualified?.[1] ?? subject;
  const patterns: readonly (readonly [Kind, RegExp])[] = [
    ["constant", /^(?:what is the value of|value of) `?([A-Z_][A-Z_0-9]*)`?$/iu],
    ["column", /^(?:what is the type of|column type of) `?([\w]+\.[\w]+)`?$/iu],
    ["workflow", /^(?:what does (?:workflow )?job )`?([\w-]+)`? depend on$/iu],
    ["symbol", /^(?:where is|where is the symbol) `([\w.:]+)` defined$/iu],
    ["binding", /^(?:what is the |show )binding `([\w]+)`$/iu],
  ];
  try {
    const route =
      /^(?:what guards|show the declaration of) `?(GET|POST|DELETE|PUT|PATCH|HEAD|OPTIONS) (\/[\w/:.-]*)`?$/iu.exec(
        text,
      );
    if (route?.[1] && route[2])
      return parseFactQuery({
        kind: "route",
        method: route[1].toUpperCase(),
        name: route[2],
        ...(scope ? { path: scope } : {}),
      });
    for (const [kind, pattern] of patterns) {
      const name = pattern.exec(text)?.[1];
      if (name !== undefined)
        return parseFactQuery({ kind, name, ...(scope ? { path: scope } : {}) });
    }
  } catch {
    return null;
  }
  return null;
}

export function factRows(query: FactQuery, files: ReturnType<GraphStore["files"]>): Row[] {
  const match = new Set(query.operands ?? [query.name]);
  const rows: Row[] = [];
  for (const file of files) {
    if (query.path !== undefined && query.path !== file.path) continue;
    for (const fact of file.facts) {
      let language = text(fact, "language");
      if (language === "")
        language = file.path.endsWith(".sql")
          ? "sql"
          : /\.ya?ml$/u.test(file.path)
            ? "yaml"
            : file.path.endsWith(".toml")
              ? "toml"
              : /\.([cm]?js)$/u.test(file.path)
                ? "javascript"
                : "typescript";
      if (query.language !== undefined && language !== query.language) continue;
      const add = (
        name: string,
        value: Value,
        start = fact.start,
        end = fact.end,
        method: string | null = null,
      ) => {
        if (!match.has(name) || rows.length > 1024) return;
        const id = structuredDigest("fact-row/1", [
          file.blob,
          file.path,
          start,
          end,
          query.kind,
          name,
          value,
        ]).slice(7);
        rows.push({ id, name, path: file.path, start, end, language, method, value });
      };
      if (query.kind === "column" && fact.kind === "sql_table") {
        for (const member of members(fact))
          add(
            `${fact.name}.${member.name}`,
            [member.type, member.optional ? "nullable-in-migration" : "required-in-migration"],
            member.line,
            member.line,
          );
      } else if (query.kind === "symbol" && fact.kind === "symbol") {
        const name = match.has(fact.name) ? fact.name : text(fact, "shortName");
        add(name, fact.data["conditional"] === true ? null : fact.name);
      } else if (
        query.kind === "binding" &&
        (fact.kind === "shader_interface" || fact.kind === "worker_binding")
      ) {
        const values = [text(fact, "kind") || text(fact, "bindingType")];
        for (const key of ["type", "stage", "group", "binding", "location", "hostBinding"]) {
          const value = text(fact, key);
          if (value !== "") values.push(`${key}=${value}`);
        }
        add(fact.name, fact.data["conditional"] === true ? null : values);
      } else if (query.kind === "route" && fact.kind === "route") {
        const method = text(fact, "method");
        add(fact.name, [method, ...list(fact, "middleware")], fact.start, fact.end, method);
      } else if (query.kind === "workflow" && fact.kind === "workflow_job") {
        add(fact.name, list(fact, "needs"));
      } else if (
        (query.kind === "constant" || query.kind === "arithmetic") &&
        fact.kind === "constant_value"
      ) {
        const value = fact.data["value"];
        if (fact.data["conditional"] === true || value === null) add(fact.name, null);
        else if (
          typeof value === "number" ||
          typeof value === "string" ||
          typeof value === "boolean"
        ) {
          add(fact.name, value);
        }
      }
    }
  }
  return [...new Map(rows.map((row) => [row.id, row])).values()];
}

export function extractFact(query: FactQuery, rows: readonly Row[]) {
  const no = (reason: string) => ({
    status: "abstained" as const,
    reason,
    value: null,
    evidence: [],
  });
  if (rows.length > 1024) return no("candidate_budget");
  const eligible = rows.filter((row) => query.method === undefined || row.method === query.method);
  const needed = query.kind === "arithmetic" ? (query.operands ?? []) : [query.name];
  const byName = needed.map((name) => eligible.filter((row) => row.name === name));
  if (byName.some((choices) => choices.length > 1)) return no("conflict");
  if (byName.some((choices) => choices.length !== 1)) return no("no_evidence");
  const child = spawnSync("python3", ["-I", "-S", "-B", worker], {
    input: JSON.stringify({
      request: {
        kind: query.kind,
        name: query.name,
        path: query.path ?? null,
        language: query.language ?? null,
        method: query.method ?? null,
        operator: query.operator ?? null,
        operands: query.operands ?? [],
      },
      candidates: eligible.map(({ start: _start, end: _end, ...row }) => row),
    }),
    encoding: "utf8",
    timeout: 5000,
    maxBuffer: 128_000,
  });
  if (child.error !== undefined || child.status !== 0) return no("fact_worker_unavailable");
  let response: unknown;
  try {
    response = JSON.parse(child.stdout);
  } catch {
    return no("unverified_response");
  }
  if (!isPlainObject(response) || response["version"] !== "repository-facts/1")
    return no("unverified_response");
  if (response["outcome"] === "abstain") return no("unsupported_fact");
  const evidence = byName.flat();
  let expected: Value = evidence[0]?.value ?? null;
  if (query.kind === "arithmetic") {
    const [a, b] = evidence.map(({ value }) => value);
    if (
      typeof a !== "number" ||
      typeof b !== "number" ||
      !Number.isSafeInteger(a) ||
      !Number.isSafeInteger(b)
    )
      return no("unsupported_fact");
    expected =
      query.operator === "add"
        ? a + b
        : query.operator === "subtract"
          ? a - b
          : query.operator === "multiply"
            ? a * b
            : b !== 0 && a % b === 0
              ? a / b
              : null;
    if (typeof expected !== "number" || !Number.isSafeInteger(expected))
      return no("unsupported_fact");
  }
  if (
    response["outcome"] !== "answer" ||
    expected === null ||
    JSON.stringify(response["value"]) !== JSON.stringify(expected) ||
    JSON.stringify(response["picks"]) !== JSON.stringify(evidence.map(({ id }) => id))
  )
    return no("unverified_response");
  return { status: "answered" as const, reason: null, value: expected, evidence };
}
