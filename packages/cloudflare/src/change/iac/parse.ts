import { ConnectorError } from "../../core/contracts/index.ts";

// Strict readers for the two formats of a Wrangler configuration. Both refuse a key that is
// written twice, because tools do not agree on which one counts. Neither runs anything.

export type Value = null | boolean | number | string | Value[] | Table;
export interface Table {
  [key: string]: Value;
}

const MAX_LENGTH = 256 * 1024;
const MAX_DEPTH = 32;

/** Characters of a source with a position. Errors give the line and never the text. */
class Cursor {
  readonly text: string;
  at = 0;

  constructor(text: string) {
    if (text.length > MAX_LENGTH)
      throw new ConnectorError("invalid_request", "a file is too large");
    // A lone carriage return would hide what follows it from a reader. Characters without a
    // shape can turn the order of a line around.
    if (/\r(?!\n)|[^\P{Cc}\t\n\r]|[\p{Cf}\u2028\u2029]/u.test(text)) {
      throw new ConnectorError("invalid_request", "a file has control characters");
    }
    this.text = text.replaceAll("\r\n", "\n");
  }

  fail(what: string): never {
    const line = this.text.slice(0, this.at).split("\n").length;
    throw new ConnectorError("invalid_request", `line ${line}: ${what}`);
  }

  get next(): string {
    return this.text[this.at] ?? "";
  }

  /** Takes what matches right here, or nothing. The pattern must be sticky. */
  match(pattern: RegExp): string | null {
    pattern.lastIndex = this.at;
    const found = pattern.exec(this.text)?.[0] ?? null;
    if (found !== null) this.at += found.length;
    return found;
  }

  take(token: string): boolean {
    if (!this.text.startsWith(token, this.at)) return false;
    this.at += token.length;
    return true;
  }

  expect(token: string): void {
    if (!this.take(token)) this.fail(`expected ${token}`);
  }
}

function set(cursor: Cursor, table: Table, key: string, value: Value): void {
  if (Object.hasOwn(table, key)) cursor.fail("a key is written twice");
  if (key === "__proto__") cursor.fail("a key is not allowed");
  table[key] = value;
}

const number = (cursor: Cursor, text: string): number => {
  const value = Number(text);
  const isWhole = /^[-+]?\d+$/.test(text);
  if (!Number.isFinite(value) || (isWhole && !Number.isSafeInteger(value))) {
    cursor.fail("a number is out of range");
  }
  return value;
};

/** JSON with comments and trailing commas, as Wrangler reads `wrangler.jsonc`. */
export function parseJsonc(text: string): Value {
  const cursor = new Cursor(text);
  const space = () => {
    while (cursor.match(/[ \t\n]+|\/\/[^\n]*|\/\*[\s\S]*?\*\//y) !== null);
    if (cursor.text.startsWith("/*", cursor.at)) cursor.fail("a comment does not end");
    return true;
  };
  const string = (): string => {
    const raw = cursor.match(/"(?:[^"\\\n\t]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y);
    return JSON.parse(raw ?? cursor.fail("not a valid string")) as string;
  };
  const value = (depth: number): Value => {
    if (depth > MAX_DEPTH) cursor.fail("too deep");
    space();
    if (cursor.next === '"') return string();
    if (cursor.take("{")) {
      const table: Table = {};
      for (space(); !cursor.take("}"); space()) {
        const key = string();
        space();
        cursor.expect(":");
        set(cursor, table, key, value(depth + 1));
        space();
        if (!cursor.take(",") && cursor.next !== "}") cursor.fail("expected a comma");
      }
      return table;
    }
    if (cursor.take("[")) {
      const list: Value[] = [];
      for (space(); !cursor.take("]"); space()) {
        list.push(value(depth + 1));
        space();
        if (!cursor.take(",") && cursor.next !== "]") cursor.fail("expected a comma");
      }
      return list;
    }
    const word = cursor.match(/true|false|null/y);
    if (word !== null) return word === "null" ? null : word === "true";
    const digits = cursor.match(/-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][-+]?\d+)?/y);
    return digits === null ? cursor.fail("not a value") : number(cursor, digits);
  };
  const result = value(0);
  space();
  if (cursor.next !== "") cursor.fail("something follows the value");
  return result;
}

const ESCAPES: Readonly<Record<string, string>> = {
  ...{ b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\" },
};

/**
 * The part of TOML 1.0 that a configuration needs. Dates, infinity and NaN are refused, because
 * no setting takes one.
 */
export function parseToml(text: string): Table {
  const cursor = new Cursor(text);
  const root: Table = {};
  /** Tables with a header of their own. */
  const headed = new Set<object>();
  /** Tables that a dotted key made. */
  const dotted = new Set<object>();
  /** Tables written as `{ ... }`. Nothing can be added to them anywhere else. */
  const inline = new Set<object>();
  /** Lists that `[[...]]` made. */
  const listed = new Set<object>();

  const blank = () => cursor.match(/[ \t]*/y);
  /** Space, comments and line ends, between values of a list or between lines. */
  const lines = () => {
    while (cursor.match(/[ \t\n]+|#[^\n]*/y) !== null);
    return true;
  };
  const end = () => {
    cursor.match(/[ \t]*(?:#[^\n]*)?/y);
    if (cursor.next !== "" && !cursor.take("\n")) cursor.fail("expected the end of the line");
  };

  const unescape = (raw: string): string =>
    raw.replace(
      /\\(?:u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|([ \t]*\n[ \t\n]*)|([\s\S]))/g,
      (_, short?: string, long?: string, wrap?: string, one?: string) => {
        if (wrap !== undefined) return "";
        const hex = short ?? long;
        if (hex === undefined) return ESCAPES[one ?? ""] ?? cursor.fail("an unknown escape");
        const point = parseInt(hex, 16);
        const isScalar = point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff);
        return isScalar ? String.fromCodePoint(point) : cursor.fail("an unknown escape");
      },
    );
  const string = (): string => {
    for (const quote of ['"""', "'''"]) {
      if (!cursor.take(quote)) continue;
      cursor.take("\n");
      const body =
        quote === '"""' ? /(?:[^\\"]|\\[\s\S]|"(?!""))*"{3,5}/y : /(?:[^']|'(?!''))*'{3,5}/y;
      const raw = cursor.match(body) ?? cursor.fail("a string does not end");
      return quote === '"""' ? unescape(raw.slice(0, -3)) : raw.slice(0, -3);
    }
    const raw =
      cursor.match(/"(?:[^"\\\n]|\\[^\n])*"|'[^'\n]*'/y) ?? cursor.fail("not a valid string");
    return raw.startsWith('"') ? unescape(raw.slice(1, -1)) : raw.slice(1, -1);
  };
  const key = (): string[] => {
    const parts: string[] = [];
    do {
      blank();
      const bare = cursor.match(/[A-Za-z0-9_-]+/y);
      if (bare !== null) parts.push(bare);
      else if (/^(?:"""|''')/.test(cursor.text.slice(cursor.at, cursor.at + 3))) {
        cursor.fail("not a valid key");
      } else parts.push(string());
      blank();
    } while (cursor.take("."));
    if (parts.length > MAX_DEPTH) cursor.fail("too deep");
    return parts;
  };

  const value = (depth: number): Value => {
    if (depth > MAX_DEPTH) cursor.fail("too deep");
    if (cursor.next === '"' || cursor.next === "'") return string();
    if (cursor.take("[")) {
      const list: Value[] = [];
      for (lines(); !cursor.take("]"); lines()) {
        list.push(value(depth + 1));
        lines();
        if (!cursor.take(",") && cursor.next !== "]") cursor.fail("expected a comma");
      }
      return list;
    }
    if (cursor.take("{")) {
      const table: Table = {};
      blank();
      if (!cursor.take("}")) {
        do pair(table, depth + 1);
        while (cursor.take(","));
        cursor.expect("}");
      }
      return table;
    }
    const word = cursor.match(/[A-Za-z0-9_+.:-]+/y) ?? cursor.fail("not a value");
    if (word === "true" || word === "false") return word === "true";
    if (/^0(?:x[0-9a-fA-F]+(?:_[0-9a-fA-F]+)*|o[0-7]+(?:_[0-7]+)*|b[01]+(?:_[01]+)*)$/.test(word)) {
      const whole = Number(word.replaceAll("_", ""));
      return Number.isSafeInteger(whole) ? whole : cursor.fail("a number is out of range");
    }
    const digits = "\\d+(?:_\\d+)*";
    const decimal = new RegExp(
      `^[-+]?(?:0|[1-9](?:_?\\d)*)(?:\\.${digits})?(?:[eE][-+]?${digits})?$`,
    );
    if (!decimal.test(word)) cursor.fail("not a value that is supported");
    return number(cursor, word.replaceAll("_", ""));
  };

  /** The table a dotted name leads to, starting at `from`. */
  const walk = (from: Table, path: readonly string[], isHeader: boolean): Table => {
    let table = from;
    for (const part of path) {
      if (!Object.hasOwn(table, part)) {
        const made: Table = {};
        set(cursor, table, part, made);
        if (!isHeader) dotted.add(made);
      }
      let found = table[part];
      if (Array.isArray(found) && isHeader && listed.has(found)) found = found.at(-1);
      if (typeof found !== "object" || found === null || Array.isArray(found)) {
        return cursor.fail("a key is written twice");
      }
      if (headed.has(found) && !isHeader) cursor.fail("a table is defined twice");
      if (inline.has(found)) cursor.fail("a table is defined twice");
      table = found;
    }
    return table;
  };
  const pair = (table: Table, depth: number) => {
    const path = key();
    cursor.expect("=");
    blank();
    const found = value(depth);
    blank();
    if (typeof found === "object" && found !== null && !Array.isArray(found)) markInline(found);
    const last = path.pop() ?? "";
    set(cursor, walk(table, path, false), last, found);
  };
  const markInline = (table: Table) => {
    inline.add(table);
    for (const one of Object.values(table)) {
      if (typeof one === "object" && one !== null && !Array.isArray(one)) markInline(one);
    }
  };

  let current = root;
  for (lines(); cursor.next !== ""; lines()) {
    if (cursor.take("[[")) {
      const path = key();
      cursor.expect("]]");
      const last = path.pop() ?? "";
      const parent = walk(root, path, true);
      if (!Object.hasOwn(parent, last)) {
        const made: Value[] = [];
        listed.add(made);
        set(cursor, parent, last, made);
      }
      const list = parent[last];
      if (!Array.isArray(list) || !listed.has(list)) return cursor.fail("a key is written twice");
      current = {};
      headed.add(current);
      list.push(current);
    } else if (cursor.take("[")) {
      const path = key();
      cursor.expect("]");
      const last = path.pop() ?? "";
      const parent = walk(root, path, true);
      if (!Object.hasOwn(parent, last)) set(cursor, parent, last, {});
      const found = parent[last];
      const isTable = typeof found === "object" && found !== null && !Array.isArray(found);
      if (!isTable || headed.has(found) || dotted.has(found) || inline.has(found)) {
        return cursor.fail("a table is defined twice");
      }
      headed.add(found);
      current = found;
    } else pair(current, 0);
    end();
  }
  return root;
}

/** Reads a configuration by the ending of its name. */
export function parseSource(path: string, text: string): Value {
  if (path.endsWith(".toml")) return parseToml(text);
  if (path.endsWith(".json") || path.endsWith(".jsonc")) return parseJsonc(text);
  throw new ConnectorError("invalid_request", "not a configuration file that can be read");
}
