import { lineCounter, type FactSink } from "./facts.ts";
import { braceSpans, maskSource } from "./source-tokens.ts";

export function extractShader(
  source: string,
  dialect: "glsl" | "wgsl",
  sink: FactSink,
  options: { lineOffset?: number; hostBinding?: string; stage?: string } = {},
): void {
  const code = maskSource(source, dialect);
  const braces = braceSpans(code);
  const line = lineCounter(source);
  const number = (offset: number) => line(offset) + (options.lineOffset ?? 0);
  const conditionalLines = new Set<number>();
  let branchDepth = 0;
  if (dialect === "glsl") {
    for (const [index, raw] of code.split("\n").entries()) {
      if (/^[ \t]*#[ \t]*if(?:def|ndef)?\b/u.test(raw)) branchDepth++;
      if (branchDepth > 0) conditionalLines.add(index + 1);
      if (/^[ \t]*#[ \t]*endif\b/u.test(raw)) {
        if (branchDepth === 0) throw new Error("unmatched shader conditional");
        branchDepth--;
      }
    }
    if (branchDepth !== 0) throw new Error("unclosed shader conditional");
  }
  const details = {
    language: dialect,
    dialect,
    hostBinding: options.hostBinding ?? null,
    stage: options.stage ?? null,
  };
  const emit = (
    kind: "symbol" | "shader_interface" | "native_unresolved",
    name: string,
    match: RegExpMatchArray,
    more: Record<string, string | number | boolean | null> = {},
    definition = false,
  ) => {
    const at = match.index ?? 0;
    const leading = /^[;{}\s]*/u.exec(match[0])?.[0].length ?? 0;
    const start = number(at + leading);
    const open = code.indexOf("{", at + match[0].length - 1);
    const end = definition && open !== -1 ? braces.get(open) : undefined;
    sink.add(
      kind,
      name,
      start,
      number(end ?? at + match[0].length - 1),
      options.hostBinding ?? null,
      {
        ...details,
        shortName: name,
        conditional: conditionalLines.has(start - (options.lineOffset ?? 0)),
        ...more,
      },
    );
  };
  if (dialect === "wgsl") {
    for (const fn of code.matchAll(
      /((?:@\w+(?:\([^()]*\))?\s*)*)\bfn[ \t]+([A-Za-z_]\w*)\s*\([^{};]*\)[^{;]*\{/gu,
    )) {
      const stage = /@(vertex|fragment|compute)\b/u.exec(fn[1] ?? "")?.[1] ?? null;
      emit("symbol", fn[2] ?? "", fn, { kind: "function", stage }, true);
    }
    for (const v of code.matchAll(
      /((?:@\w+(?:\([^()]*\))?\s*)*)\bvar(?:\s*<\s*([\w, ]+)>)?\s+(\w+)\s*:\s*([^;{}\n]+);/gu,
    )) {
      const attributes = v[1] ?? "";
      const group = /@group\s*\(\s*(\d+)\s*\)/u.exec(attributes)?.[1] ?? null;
      const binding = /@binding\s*\(\s*(\d+)\s*\)/u.exec(attributes)?.[1] ?? null;
      if (group !== null || binding !== null || v[2]?.startsWith("uniform") === true) {
        emit("shader_interface", v[3] ?? "", v, {
          kind: (v[2] ?? "resource").trim(),
          type: v[4]?.trim() ?? "",
          group,
          binding,
        });
      }
    }
    for (const field of code.matchAll(
      /@location\s*\(\s*(\d+)\s*\)\s+(\w+)\s*:\s*([\w<> ,]+)(?=[,)\n])/gu,
    )) {
      emit("shader_interface", field[2] ?? "", field, {
        kind: "stage-location",
        location: field[1] ?? "",
        type: field[3]?.trim() ?? "",
      });
    }
  } else {
    for (const fn of code.matchAll(
      /(?:^|[;\n}])\s*(?:void|bool|u?int|float|double|[biu]?vec[234]|mat[234])\s+(\w+)\s*\([^{};]*\)\s*\{/gu,
    )) {
      emit("symbol", fn[1] ?? "", fn, { kind: "function", entry: fn[1] === "main" }, true);
    }
    for (const value of code.matchAll(
      /(?:layout\s*\(([^()]*)\)\s*)?\b(uniform|in|out|varying|attribute)\s+(?:(?:lowp|mediump|highp)\s+)?(\w+)\s+(\w+)(?:\s*\[[^\]\n]*\])?\s*;/gu,
    )) {
      const location = /\blocation\s*=\s*(\d+)/u.exec(value[1] ?? "")?.[1] ?? null;
      const binding = /\bbinding\s*=\s*(\d+)/u.exec(value[1] ?? "")?.[1] ?? null;
      emit("shader_interface", value[4] ?? "", value, {
        kind: value[2] ?? "",
        type: value[3] ?? "",
        location,
        binding,
      });
    }
    for (const directive of code.matchAll(
      /^[ \t]*#[ \t]*(include|if|ifdef|ifndef|define|elif)\b[^\n]*/gmu,
    )) {
      emit("native_unresolved", directive[1] ?? "preprocessor", directive, {
        reason: "shader-preprocessor",
      });
    }
  }
}
