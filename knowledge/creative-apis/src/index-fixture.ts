import { sha256 } from "../../../packages/contracts/src/index.ts";

export type Grammar = "pde" | "cpp" | "faust" | "glsl" | "wgsl" | "mixed";
interface Site {
  readonly symbol: string;
  readonly line: number;
  readonly kind: "declaration" | "call" | "binding";
  readonly dialect: Grammar;
  readonly slot?: string;
}

const controlWords = new Set(["if", "while", "for", "switch", "return"]);
const shaders = /^\/\/\s*fixture-shader\s+(glsl|wgsl)\s*$/u;

/** Conservative token indexing for original fixtures. Authority never comes from comments. */
export function indexFixture(source: string, grammar: Grammar | null) {
  if (source.length > 65_536) throw new Error("index_input_limit");
  const digest = sha256(source);
  if (!grammar) return { digest, grammar, status: "unavailable" as const, sites: [] };
  const sites: Site[] = [];
  let dialect: Grammar = grammar;
  let shader = false;
  const delimiters: string[] = [];
  let hostDelimiters: string[] = [];
  const opening = new Set(["{", "(", "["]);
  const closing: Readonly<Record<string, string>> = { "}": "{", ")": "(", "]": "[" };
  let partial = false;
  let inComment = false;
  for (const [index, raw] of source.split("\n").entries()) {
    const marker = grammar === "mixed" && !inComment ? raw.trim().match(shaders) : null;
    if (marker) {
      if (shader) {
        partial = true;
        continue;
      }
      hostDelimiters = delimiters.splice(0);
      dialect = marker[1] === "wgsl" ? "wgsl" : "glsl";
      shader = true;
      continue;
    }
    if (!inComment && grammar === "mixed" && raw.trim() === "// end-fixture-shader") {
      if (!shader || delimiters.length) partial = true;
      delimiters.splice(0, delimiters.length, ...hostDelimiters);
      hostDelimiters = [];
      dialect = grammar;
      shader = false;
      continue;
    }
    // Preserve positions while masking strings, comments and multiline comment content.
    let line = "";
    for (let cursor = 0; cursor < raw.length; cursor++) {
      const pair = raw.slice(cursor, cursor + 2);
      if (inComment && pair === "*/") {
        inComment = false;
        cursor++;
        line += "  ";
        continue;
      }
      if (inComment) {
        line += " ";
        continue;
      }
      if (pair === "/*") {
        inComment = true;
        cursor++;
        line += "  ";
        continue;
      }
      if (pair === "//") break;
      const char = raw[cursor];
      if (char === '"' || char === "'") {
        line += " ";
        let closed = false;
        while (++cursor < raw.length) {
          line += " ";
          if (raw[cursor] === "\\") {
            cursor++;
            line += " ";
            continue;
          }
          if (raw[cursor] === char) {
            closed = true;
            break;
          }
        }
        if (!closed) partial = true;
        continue;
      }
      line += char ?? "";
    }
    const clean = line.trim();
    if (
      /^\s*#\s*(?:define|include|if|ifdef|ifndef|error)/u.test(clean) ||
      /\b(?:dynamicDispatch|eval)\s*\(/u.test(clean)
    )
      partial = true;
    for (const token of line) {
      if (opening.has(token)) delimiters.push(token);
      if (Object.hasOwn(closing, token) && delimiters.pop() !== closing[token]) partial = true;
    }
    const lnum = index + 1;
    const wgsl = /@group\((\d+)\)\s+@binding\((\d+)\)\s+var(?:<\w+(?:,\s*\w+)?>)?\s+(\w+)/u.exec(
      clean,
    );
    const glsl = /\buniform\s+(?:(?:lowp|mediump|highp)\s+)?\w+\s+(\w+)/u.exec(clean);
    if (wgsl?.[3] && dialect === "wgsl") {
      sites.push({
        symbol: wgsl[3],
        line: lnum,
        kind: "binding",
        dialect,
        slot: `group/${wgsl[1]}/binding/${wgsl[2]}`,
      });
    } else if (glsl?.[1] && (dialect === "glsl" || dialect === "mixed")) {
      sites.push({ symbol: glsl[1], line: lnum, kind: "binding", dialect });
    } else if (/@(?:group|binding)\s*\(/u.test(clean)) {
      partial = true;
    }
    const declaration =
      /^(?:(?:void|float|int|auto|double|fn|vec[234])\s+)([A-Za-z_]\w*)\s*\(/u.exec(clean);
    if (declaration?.[1])
      sites.push({ symbol: declaration[1], line: lnum, kind: "declaration", dialect });
    for (const call of clean.matchAll(/\b([A-Za-z_]\w*)\s*\(/gu)) {
      const symbol = call[1];
      if (
        !symbol ||
        controlWords.has(symbol) ||
        symbol === declaration?.[1] ||
        clean.includes(`@${symbol}(`)
      )
        continue;
      sites.push({ symbol, line: lnum, kind: "call", dialect });
    }
  }
  return {
    digest,
    grammar,
    status:
      partial || delimiters.length > 0 || inComment || shader
        ? ("partial" as const)
        : ("indexed" as const),
    sites,
  };
}

export interface HostSlot {
  readonly symbol: string;
  readonly hostLine: number;
  readonly slot: string;
}

/** Host slots come from the caller's typed fixture manifest, with source coordinates. */
export function linkFixtureBindings(
  shader: ReturnType<typeof indexFixture>,
  host: readonly HostSlot[],
) {
  if (shader.status !== "indexed")
    return { status: "withheld" as const, links: [], unresolved: ["incomplete_shader_index"] };
  const shaderBindings = shader.sites.filter(({ kind }) => kind === "binding");
  const declaredSlots = shaderBindings.flatMap(({ slot }) => (slot === undefined ? [] : [slot]));
  if (new Set(declaredSlots).size !== declaredSlots.length)
    return { status: "withheld" as const, links: [], unresolved: ["ambiguous_shader_slot"] };
  const links = [];
  const unresolved = new Set<string>();
  for (const item of host) {
    const matches = shaderBindings.filter(({ symbol }) => symbol === item.symbol);
    const binding = matches.length === 1 ? matches[0] : undefined;
    if (
      binding === undefined ||
      (binding.slot !== undefined && binding.slot !== item.slot) ||
      !Number.isSafeInteger(item.hostLine) ||
      item.hostLine < 1 ||
      !/^[a-zA-Z0-9._:/-]{1,60}$/u.test(item.slot) ||
      host.filter(({ symbol, slot }) => symbol === item.symbol || slot === item.slot).length !== 1
    ) {
      unresolved.add(item.symbol);
    } else {
      links.push({
        symbol: item.symbol,
        hostLine: item.hostLine,
        shaderLine: binding.line,
        slot: item.slot,
        dialect: binding.dialect,
      });
    }
  }
  for (const binding of shaderBindings) {
    if (!links.some(({ symbol }) => symbol === binding.symbol)) unresolved.add(binding.symbol);
  }
  return {
    status: unresolved.size === 0 ? ("linked" as const) : ("withheld" as const),
    links,
    unresolved: [...unresolved],
  };
}
