/**
 * The TOML subset used by wrangler files: comments, tables, arrays of tables, strings, integers,
 * booleans, arrays and inline tables. Anything else is an error, because a silently skipped key
 * would read as "not configured".
 */
export type TomlValue = string | number | boolean | TomlValue[] | { [key: string]: TomlValue };

export interface TomlEntry {
  /** Empty for the marker that each table header leaves, so that an empty table is still seen. */
  key: string;
  /** Dotted table path. Arrays of tables carry their index, for example `queues.producers.0`. */
  table: string;
  value: TomlValue;
  line: number;
}

class Reader {
  private at = 0;
  private readonly source: string;
  constructor(source: string) {
    this.source = source;
  }
  private fail(message: string): never {
    throw new Error(`toml line ${this.line()}: ${message}`);
  }
  line(): number {
    return this.source.slice(0, this.at).split("\n").length;
  }
  done(): boolean {
    return this.at >= this.source.length;
  }
  peek(): string {
    return this.source.charAt(this.at);
  }
  /** Skips blanks and comments. Returns the new position. */
  skip(newlines: boolean): number {
    for (;;) {
      const c = this.peek();
      if (c === "#") while (!this.done() && this.peek() !== "\n") this.at++;
      else if (c === " " || c === "\t" || c === "\r" || (newlines && c === "\n")) this.at++;
      else return this.at;
    }
  }
  expect(token: string): void {
    if (!this.source.startsWith(token, this.at)) this.fail(`expected ${token}`);
    this.at += token.length;
  }
  take(token: string): boolean {
    if (!this.source.startsWith(token, this.at)) return false;
    this.at += token.length;
    return true;
  }
  match(pattern: RegExp): string {
    const sticky = new RegExp(pattern.source, "y");
    sticky.lastIndex = this.at;
    const found = sticky.exec(this.source)?.[0];
    if (found === undefined) return this.fail("unsupported syntax");
    this.at += found.length;
    return found;
  }
  value(): TomlValue {
    const c = this.peek();
    if (c === '"') return JSON.parse(this.match(/"(?:[^"\\\n]|\\.)*"/)) as string;
    if (c === "[") {
      this.expect("[");
      const items: TomlValue[] = [];
      for (this.skip(true); !this.take("]"); this.skip(true)) {
        items.push(this.value());
        this.skip(true);
        if (!this.take(",") && this.peek() !== "]") return this.fail("expected , or ]");
      }
      return items;
    }
    if (c === "{") {
      this.expect("{");
      const table: Record<string, TomlValue> = {};
      for (this.skip(false); !this.take("}"); this.skip(false)) {
        const key = this.match(/[A-Za-z0-9_-]+/);
        this.skip(false);
        this.expect("=");
        this.skip(false);
        if (Object.hasOwn(table, key)) return this.fail("duplicate key");
        table[key] = this.value();
        this.skip(false);
        if (!this.take(",") && this.peek() !== "}") return this.fail("expected , or }");
      }
      return table;
    }
    const word = this.match(/true|false|[+-]?\d+(?![\d.eE:-])/);
    return word === "true" || word === "false" ? word === "true" : Number(word);
  }
}

export function parseToml(source: string): TomlEntry[] {
  const reader = new Reader(source);
  const entries: TomlEntry[] = [];
  const counts = new Map<string, number>();
  let table = "";
  const seen = new Set<string>();
  /** TOML forbids repeats. Here one of the two values would silently win. */
  const once = (name: string, line: number): void => {
    if (seen.has(name)) throw new Error(`toml line ${line}: duplicate ${name}`);
    seen.add(name);
  };
  for (reader.skip(true); !reader.done(); reader.skip(true)) {
    const line = reader.line();
    if (reader.take("[[")) {
      const name = reader.match(/[A-Za-z0-9_.-]+/);
      reader.expect("]]");
      const index = counts.get(name) ?? 0;
      counts.set(name, index + 1);
      table = `${name}.${index}`;
      entries.push({ table, key: "", value: true, line });
    } else if (reader.take("[")) {
      table = reader.match(/[A-Za-z0-9_.-]+/);
      reader.expect("]");
      once(`[${table}]`, line);
      entries.push({ table, key: "", value: true, line });
    } else {
      const key = reader.match(/[A-Za-z0-9_-]+/);
      reader.skip(false);
      reader.expect("=");
      reader.skip(false);
      once(`${table}/${key}`, line);
      entries.push({ table, key, value: reader.value(), line });
    }
    reader.skip(false);
    if (!reader.done() && reader.peek() !== "\n")
      throw new Error(`toml line ${line}: trailing text`);
  }
  return entries;
}
