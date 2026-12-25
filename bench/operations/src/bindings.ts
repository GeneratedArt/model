/** Reads the part of TOML that the product's wrangler files use. Anything else throws. */
export type TomlTable = { [key: string]: TomlValue };
export type TomlValue = string | number | boolean | TomlValue[] | TomlTable;

export function parseToml(text: string): TomlTable {
  const root: TomlTable = {};
  let table = root;
  const named = new Set<TomlTable>();
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = strip(lines[i] ?? "");
    if (line === "") continue;
    const header = /^(\[\[?)([A-Za-z0-9_.-]+)(\]\]?)$/.exec(line);
    if (header) {
      if (header[1]?.length !== header[3]?.length) throw new Error(`line ${i + 1}: bad table`);
      table = open(root, (header[2] ?? "").split("."), header[1] === "[[");
      if (named.has(table)) throw new Error(`line ${i + 1}: table repeated`);
      named.add(table);
      continue;
    }
    const pair = /^([A-Za-z0-9_-]+)\s*=\s*(.*)$/.exec(line);
    if (!pair) throw new Error(`line ${i + 1}: not supported`);
    let value = pair[2] ?? "";
    while (value.startsWith("[") && !balanced(value)) {
      if (++i >= lines.length) throw new Error("unclosed array");
      value += ` ${strip(lines[i] ?? "")}`;
    }
    const key = safeKey(pair[1] ?? "");
    if (Object.hasOwn(table, key)) throw new Error(`line ${i + 1}: duplicate key`);
    const [parsed, rest] = read(value.trim());
    if (rest.trim() !== "") throw new Error(`line ${i + 1}: trailing text`);
    table[key] = parsed;
  }
  return root;
}

function safeKey(key: string): string {
  if (key === "" || key === "__proto__") throw new Error("key not supported");
  return key;
}

/** Removes a comment, leaving a `#` inside a string alone. */
function strip(line: string): string {
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '"' && line[i - 1] !== "\\") quoted = !quoted;
    else if (line[i] === "#" && !quoted) return line.slice(0, i).trim();
  }
  return line.trim();
}
function balanced(text: string): boolean {
  const bare = text.replace(/"(?:[^"\\]|\\.)*"/g, "");
  return bare.split("[").length === bare.split("]").length;
}
function open(root: TomlTable, path: string[], array: boolean): TomlTable {
  let at = root;
  path.forEach((key, i) => {
    safeKey(key);
    const last = i === path.length - 1;
    const found = Object.hasOwn(at, key) ? at[key] : undefined;
    if (last && array) {
      const list = found ?? [];
      if (!Array.isArray(list)) throw new Error("not an array of tables");
      const next: TomlTable = {};
      list.push(next);
      at[key] = list;
      at = next;
      return;
    }
    const next = Array.isArray(found) ? found.at(-1) : (found ?? {});
    if (typeof next !== "object" || Array.isArray(next)) throw new Error("not a table");
    if (found === undefined) at[key] = next;
    at = next;
  });
  return at;
}
function read(text: string): [TomlValue, string] {
  const string = /^"((?:[^"\\]|\\.)*)"/.exec(text);
  if (string) return [JSON.parse(string[0]) as string, text.slice(string[0].length)];
  const scalar = /^(true|false|-?\d+(?:\.\d+)?)\b/.exec(text);
  if (scalar && /^-?0\d/.test(scalar[0])) throw new Error("bad number");
  if (scalar && /^-?\d+$/.test(scalar[0]) && !Number.isSafeInteger(Number(scalar[0])))
    throw new Error("number out of range");
  if (scalar)
    return [
      scalar[0] === "true" ? true : scalar[0] === "false" ? false : Number(scalar[0]),
      text.slice(scalar[0].length),
    ];
  if (text.startsWith("[")) {
    const list: TomlValue[] = [];
    let rest = text.slice(1).trimStart();
    while (!rest.startsWith("]")) {
      const [value, after] = read(rest);
      list.push(value);
      rest = after.trimStart();
      if (rest.startsWith(",")) rest = rest.slice(1).trimStart();
      else if (!rest.startsWith("]")) throw new Error("bad array");
    }
    return [list, rest.slice(1)];
  }
  if (text.startsWith("{")) {
    const table: TomlTable = {};
    let rest = text.slice(1).trimStart();
    while (!rest.startsWith("}")) {
      const key = /^([A-Za-z0-9_-]+)\s*=\s*/.exec(rest);
      if (!key?.[1]) throw new Error("bad inline table");
      const [value, after] = read(rest.slice(key[0].length));
      if (Object.hasOwn(table, key[1])) throw new Error("duplicate key");
      table[safeKey(key[1])] = value;
      rest = after.trimStart();
      if (rest.startsWith(",")) rest = rest.slice(1).trimStart();
      else if (!rest.startsWith("}")) throw new Error("bad inline table");
    }
    return [table, rest.slice(1)];
  }
  throw new Error("value not supported");
}

/**
 * Names that a Worker has in one Wrangler environment. Bindings and vars are
 * not inherited: a named environment has only what it declares itself.
 * https://developers.cloudflare.com/workers/wrangler/environments/
 */
export function declaredNames(config: TomlTable, environment: string | null): Set<string> | null {
  let scope = config;
  if (environment !== null) {
    const envs = config["env"];
    const found =
      typeof envs === "object" && !Array.isArray(envs) && Object.hasOwn(envs, environment)
        ? envs[environment]
        : undefined;
    if (typeof found !== "object" || Array.isArray(found)) return null;
    scope = found;
  }
  const names = new Set<string>();
  const add = (value: TomlValue | undefined) => {
    for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value])
      if (typeof item === "object" && !Array.isArray(item) && typeof item["binding"] === "string")
        names.add(item["binding"]);
  };
  for (const key of ["d1_databases", "kv_namespaces", "r2_buckets", "browser"]) add(scope[key]);
  const queues = scope["queues"];
  if (typeof queues === "object" && !Array.isArray(queues)) add(queues["producers"]);
  const vars = scope["vars"];
  if (typeof vars === "object" && !Array.isArray(vars))
    for (const name of Object.keys(vars)) names.add(name);
  return names;
}
