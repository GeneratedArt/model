import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isPlainObject } from "@generatedart/contracts";
import { lineCounter, type Fact, type FactSink } from "./facts.ts";
import { braceSpans, maskSource } from "./source-tokens.ts";

const python = fileURLToPath(new URL("./inspect_python.py", import.meta.url));

interface PySource {
  readonly path: string;
  readonly source: string;
}

/** Bounded AST extraction from stdin. The worker never imports or evaluates target files. */
export function pythonFacts(files: readonly PySource[]): Fact[][] {
  if (files.length === 0) return [];
  const results: Fact[][] = [];
  for (let offset = 0; offset < files.length;) {
    const batch: PySource[] = [];
    let bytes = 2;
    for (const candidate of files.slice(offset, offset + 16)) {
      bytes += Buffer.byteLength(JSON.stringify(candidate.source)) + 1;
      if (bytes > 9_000_000) break;
      batch.push(candidate);
    }
    if (batch.length === 0) throw new Error("python_extractor_budget");
    offset += batch.length;
    const child = spawnSync("python3", ["-I", "-S", "-B", python], {
      input: JSON.stringify(batch.map((f) => f.source)),
      encoding: "utf8",
      timeout: 15_000,
      maxBuffer: 22 * 1024 * 1024,
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", LC_ALL: "C.UTF-8" },
    });
    if (child.error !== undefined || child.status !== 0) {
      // Do not cache a tool outage as a valid empty index.
      throw new Error("python_extractor_unavailable");
    }
    const value: unknown = JSON.parse(child.stdout);
    if (!Array.isArray(value) || value.length !== batch.length)
      throw new Error("python_extractor_protocol");
    for (const [index, raw] of value.entries()) {
      if (!Array.isArray(raw) || raw.length > 5000) throw new Error("python_extractor_protocol");
      const source = batch[index]?.source ?? "";
      const lines = source.split("\n").length;
      const parsed = raw.map((fact: unknown): Fact => {
        if (
          !isPlainObject(fact) ||
          !["symbol", "import", "native_unresolved", "parse_error", "constant_value"].includes(
            String(fact["kind"]),
          ) ||
          typeof fact["name"] !== "string" ||
          fact["name"].length > 512 ||
          !Number.isSafeInteger(fact["start"]) ||
          !Number.isSafeInteger(fact["end"]) ||
          (fact["start"] as number) < 1 ||
          (fact["end"] as number) > lines ||
          (fact["start"] as number) > (fact["end"] as number) ||
          !isPlainObject(fact["data"]) ||
          (fact["scope"] !== null && typeof fact["scope"] !== "string")
        )
          throw new Error("python_extractor_protocol");
        return fact as unknown as Fact;
      });
      results.push(parsed);
    }
  }
  return results;
}

export function extractRust(source: string, sink: FactSink): void {
  const code = maskSource(source, "rust");
  const spans = braceSpans(code);
  const line = lineCounter(source);
  const blocks: { qualifier: string; end: number; macro: boolean; conditional: boolean }[] = [];
  // Rust's higher grammar is intentionally unresolved for inferred types, macros and imports.
  const statements =
    /(^|[;{}\n])\s*((?:#\s*\[[^\]\n]+\]\s*)*)(?:pub(?:\([^)]*\))?\s+)?(?:(?:async|const|unsafe|extern)\s+)*(?:(fn|mod|struct|enum|trait|const|type|static)\s+([A-Za-z_][\w]*)|(impl)\s+([^;{\n]+)|(?:macro_rules\s*!\s*)(\w+)|(use)\s+([^;\n]+);)/gu;
  let depth = 0;
  let scanned = 0;
  for (const m of code.matchAll(statements)) {
    const boundary = m.index + (m[1]?.length ?? 0);
    const at = boundary + code.slice(boundary, m.index + m[0].length).search(/\S/u);
    for (; scanned < at; scanned++) {
      if (code[scanned] === "{") depth++;
      if (code[scanned] === "}") depth--;
    }
    while (blocks.length > 0 && (blocks.at(-1)?.end ?? -1) < at) blocks.pop();
    if (blocks.some((b) => b.macro)) continue;
    const tag =
      m[5] === "impl"
        ? "impl"
        : m[7] !== undefined
          ? "macro"
          : m[8] === "use"
            ? "use"
            : (m[3] ?? "");
    const ident =
      (tag === "impl" ? m[6] : tag === "macro" ? m[7] : tag === "use" ? m[9] : m[4])?.trim() ?? "";
    if (tag === "" || ident === "" || ident.length > 200) continue;
    const parent = blocks.at(-1)?.qualifier ?? null;
    const qualified = parent === null ? ident : `${parent}::${ident}`;
    const headEnd = m.index + m[0].length;
    const nextBrace = code.indexOf("{", headEnd);
    const nextEnd = code.indexOf(";", headEnd);
    const opening = nextBrace !== -1 && (nextEnd === -1 || nextBrace < nextEnd) ? nextBrace : -1;
    const close = spans.get(opening);
    const marker = m[2] ?? "";
    const conditional =
      blocks.some((block) => block.conditional) ||
      /#\s*\[\s*(?:cfg(?:_attr)?|path)\b/u.test(marker);
    const startLine = line(at);
    const endLine = line(tag === "use" ? headEnd - 1 : (close ?? headEnd - 1));
    const data = {
      language: "rust",
      dialect: "rust-source",
      kind: tag,
      shortName: ident,
      conditional,
    };
    if (tag === "use" || tag === "macro" || conditional || (tag === "mod" && close === undefined)) {
      sink.add(
        "native_unresolved",
        ident,
        startLine,
        tag === "macro" ? startLine : endLine,
        parent,
        {
          ...data,
          reason: conditional
            ? "conditional-compilation"
            : tag === "macro"
              ? "macro-expansion"
              : "rust-module-resolution",
        },
      );
    }
    if (tag !== "use" && tag !== "macro")
      sink.add("symbol", qualified, startLine, endLine, parent, data);
    if (tag === "const" && depth === 0) {
      const simpleTail =
        nextEnd >= headEnd && nextEnd - headEnd <= 160 && (nextBrace === -1 || nextEnd < nextBrace);
      sink.add("constant_value", ident, startLine, simpleTail ? line(nextEnd) : startLine, null, {
        ...data,
        value: conditional || !simpleTail ? null : rustLiteral(code.slice(headEnd, nextEnd)),
      });
    }
    if (close !== undefined && ["impl", "mod", "fn", "trait", "macro"].includes(tag)) {
      blocks.push({ qualifier: qualified, end: close, macro: tag === "macro", conditional });
    }
  }
}

/** Source literals only. Never resolve a name, evaluate a Rust expression or expand a macro. */
function rustLiteral(tail: string): number | boolean | null {
  const boolean = /^\s*:\s*bool\s*=\s*(true|false)\s*$/u.exec(tail)?.[1];
  if (boolean !== undefined) return boolean === "true";
  const integer = /^\s*:\s*([ui])(8|16|32|64|128)\s*=\s*(-?[0-9][0-9_]*)\s*$/u.exec(tail);
  if (integer?.[3] === undefined) return null;
  const value = Number(integer[3].replaceAll("_", ""));
  const signed = integer[1] === "i";
  const limit = 2 ** (Number(integer[2]) - (signed ? 1 : 0));
  return Number.isSafeInteger(value) && value >= (signed ? -limit : 0) && value < limit
    ? value
    : null;
}
