import { sha256 } from "@generatedart/contracts";
import type { Fact, FactKind } from "./extract.ts";
import { parseToml, type TomlEntry, type TomlValue } from "./toml.ts";

const CONFIG = /^(?:workers\/([A-Za-z0-9_-]+)\/|(app)\/)?wrangler\.(toml|jsonc?)$/;

/** The Worker a configuration file belongs to. The one at the repository root is `root`. */
export function workerOf(path: string): string | undefined {
  const match = CONFIG.exec(path);
  return match === null ? undefined : (match[1] ?? match[2] ?? "root");
}

const isTable = (value: TomlValue | undefined): value is { [key: string]: TomlValue } =>
  typeof value === "object" && !Array.isArray(value);
const show = (value: TomlValue | undefined): string =>
  typeof value === "string" ? value : JSON.stringify(value ?? null);
const join = (table: string, key: string): string => (table === "" ? key : `${table}.${key}`);

/** Blanks comments and trailing commas, keeping every newline so that line numbers stay right. */
function stripJsonc(source: string): string {
  return source
    .replace(/"(?:[^"\\\n]|\\.)*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (token) =>
      token.startsWith('"') ? token : token.replace(/[^\n]/g, " "),
    )
    .replace(/"(?:[^"\\\n]|\\.)*"|,(?=\s*[}\]])/g, (token) => (token === "," ? " " : token));
}

function jsonEntries(source: string): TomlEntry[] {
  const plain = stripJsonc(source);
  const root = JSON.parse(plain) as TomlValue;
  if (!isTable(root)) throw new Error("configuration is not an object");
  return Object.entries(root).map(([key, value]) => {
    const at = plain.indexOf(JSON.stringify(key));
    return { table: "", key, value, line: plain.slice(0, Math.max(at, 0)).split("\n").length };
  });
}

/**
 * Expands inline tables and arrays of tables, so that `triggers = { crons = [] }`, `[triggers]` and
 * the JSON form all give the same entries. Every table also leaves a marker with an empty key.
 */
function expand(entry: TomlEntry): TomlEntry[] {
  const { table, key, value, line } = entry;
  const inside = (path: string, body: { [key: string]: TomlValue }): TomlEntry[] => [
    { table: path, key: "", value: true, line },
    ...Object.entries(body).flatMap(([k, v]) => expand({ table: path, key: k, value: v, line })),
  ];
  if (key !== "" && isTable(value)) return inside(join(table, key), value);
  if (key !== "" && Array.isArray(value) && value.length > 0 && value.every(isTable)) {
    return value.flatMap((item, i) => inside(join(join(table, key), String(i)), item));
  }
  return [entry];
}

const RESOURCE_ID = /(?:^|_)id$/;

/**
 * Facts for one Wrangler file. Anything without a kind of its own becomes a `setting`, so an unknown
 * key is visible in the map and in a diff. It is never dropped.
 */
export function workerFacts(path: string, source: string): Fact[] {
  const worker = workerOf(path);
  if (worker === undefined) throw new Error(`${path} is not a Worker configuration`);
  const entries = (path.endsWith(".toml") ? parseToml(source) : jsonEntries(source)).flatMap(
    expand,
  );
  const facts: Fact[] = [];
  const scopes = new Set<string>();

  for (const entry of entries) {
    const scoped = /^env\.([^.]+)(?:\.(.*))?$/.exec(entry.table);
    const scope = scoped?.[1] ?? "default";
    const table = scoped === null ? entry.table : (scoped[2] ?? "");
    const { key, value, line } = entry;
    const add = (kind: FactKind, name: string, text: string): void => {
      const id = `${kind}:${worker}:${scope}${name === "" ? "" : `:${name}`}`;
      facts.push({ id, kind, value: text, path, line });
    };
    const sibling = (name: string): TomlValue | undefined =>
      entries.find((e) => e.table === entry.table && e.key === name)?.value;

    if (scoped !== null && !scopes.has(scope)) {
      scopes.add(scope);
      add("environment", "", "declared");
    }
    if (key === "") continue;

    const consumer = /^queues\.consumers\.\d+$/.test(table);
    const producer = /^queues\.producers\.\d+$/.test(table);
    const durable = /^durable_objects\.bindings\.\d+$/.test(table);
    const email = /^send_email\.\d+$/.test(table);
    const route = /^(?:routes\.\d+|route)$/.test(table);

    if (table === "" && key === "name") add("worker", "", show(value));
    else if (table === "" && (key === "routes" || key === "route")) {
      for (const item of Array.isArray(value) ? value : [value]) {
        const pattern = isTable(item) ? show(item["pattern"]) : show(item);
        add("route", pattern, pattern);
      }
    } else if (route && key === "pattern") add("route", show(value), show(value));
    else if (table === "vars") add("var", key, show(value));
    else if (table.startsWith("vars.")) add("var", `${table.slice(5)}.${key}`, show(value));
    else if (table === "triggers" && key === "crons") add("cron", "", show(value));
    else if (producer && key === "binding") {
      add("binding", show(value), `queue:${show(sibling("queue"))}`);
      add("queue", `produces:${show(sibling("queue"))}`, "producer");
    } else if (consumer && key === "queue") {
      const dead = sibling("dead_letter_queue");
      add("queue", `consumes:${show(value)}`, `consumer dlq=${show(dead)}`);
    } else if (durable && key === "name") {
      const script = sibling("script_name");
      const where = script === undefined ? "" : `@${show(script)}`;
      add("binding", show(value), `durable_object:${show(sibling("class_name"))}${where}`);
    } else if (email && key === "name") add("binding", show(value), "send_email");
    else if (key === "binding") {
      const kind = table.replace(/\.\d+$/, "");
      const target = sibling("database_name") ?? sibling("bucket_name") ?? sibling("service");
      // An ID is configuration, not proof that a resource exists. A fingerprint is enough to
      // see whether two declarations name the same one.
      const id = sibling("database_id") ?? sibling("id");
      const named = target === undefined ? "" : `:${show(target)}`;
      const print = id === undefined ? "" : ` id=${sha256(show(id)).slice(7, 19)}`;
      add("binding", show(value), `${kind}${named}${print}`);
    } else {
      const consumed =
        (producer && key === "queue") ||
        (consumer && key === "dead_letter_queue") ||
        (durable && ["class_name", "script_name"].includes(key)) ||
        (sibling("binding") !== undefined &&
          ["database_name", "bucket_name", "service", "database_id", "id"].includes(key));
      if (consumed) continue;
      const text = show(value);
      const shown = RESOURCE_ID.test(key) ? `id=${sha256(text).slice(7, 19)}` : text;
      add("setting", join(table, key), shown);
    }
  }
  return facts;
}
