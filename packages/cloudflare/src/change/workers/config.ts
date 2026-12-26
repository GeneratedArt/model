import { isPlainObject } from "@generatedart/contracts";
import { ConnectorError } from "../../core/contracts/index.ts";

// What a Wrangler configuration means for one environment. Reading the file, with its duplicate
// keys and TOML, belongs to `change/iac`. This starts from the parsed value.

/** A binding as the file names it, still with the provider's own names and IDs. */
export type ConfigBinding =
  | { readonly type: "plain_text"; readonly name: string; readonly text: string }
  | { readonly type: "secret_text"; readonly name: string }
  | {
      readonly type: "kv_namespace" | "r2_bucket" | "d1" | "queue" | "service";
      readonly name: string;
      readonly provider: string;
    }
  | {
      readonly type: "durable_object_namespace";
      readonly name: string;
      readonly className: string;
    };

export interface Preview {
  readonly type: "kv_namespace" | "r2_bucket";
  readonly name: string;
  readonly provider: string;
}

export interface ResolvedConfig {
  readonly name: string;
  readonly main: string;
  readonly compatibilityDate: string;
  readonly compatibilityFlags: readonly string[];
  readonly bindings: readonly ConfigBinding[];
  /** What `wrangler dev` binds instead. No upload uses it, but it must be granted as well. */
  readonly previews: readonly Preview[];
  /** Tag of the last Durable Object migration. Null when there is none. */
  readonly migrationTag: string | null;
  /** Parts of the file that a Worker upload does not apply. */
  readonly notApplied: readonly string[];
}

export interface Diagnostic {
  readonly level: "error" | "warning";
  /** Where, as a path of keys and of positions in lists, which start at 0. */
  readonly at: string;
  readonly what: string;
}

/** An environment inherits none of these. Leaving one out silently removes the binding. */
const NOT_INHERITED = [
  ...["vars", "secrets", "kv_namespaces", "r2_buckets", "d1_databases", "queues", "services"],
  "durable_objects",
];
const INHERITED = ["name", "main", "compatibility_date", "compatibility_flags", "migrations"];
/** Applied by other operations, never by an upload. */
const APPLIED_ELSEWHERE = [
  ...["route", "routes", "triggers", "workers_dev", "preview_urls", "observability", "logpush"],
];
/** These only affect the build or the local machine. */
const LOCAL = ["$schema", "minify", "keep_names", "upload_source_maps", "dev", "no_bundle"];
const KNOWN = new Set([...NOT_INHERITED, ...INHERITED, ...APPLIED_ELSEWHERE, ...LOCAL]);

const SECRET_NAME = /SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|PRIVATE|CREDENTIAL|KEY$|_KEY_/i;
/** A URL with a password, a key file, or the usual start of a token. */
const SECRET_VALUE = new RegExp(
  [
    ":\\/\\/[^/\\s@:]*:[^/\\s@]+@|-----BEGIN",
    // Without the separator, words such as "skip" or "ghost" would be taken for keys.
    "^(?:sk|rk|whsec|gh[a-z]|github_pat|xox[a-z])[_-][\\w-]{11}|^(?:AKIA|eyJ)[\\w-]{12}",
    "^[sr]k(?=[A-Za-z]*\\d)[A-Za-z0-9]{24}",
  ].join("|"),
);
/** Long, with letters and digits and nothing between them, or the start of a UUID. */
const OPAQUE = /(?=[A-Za-z]*\d)(?=\d*[A-Za-z])[A-Za-z0-9]{24}|[0-9a-f]{8}-[0-9a-f]{4}-/;
const BINDING_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;

/** More entries of one list, or more diagnostics, are not looked at, and nothing is valid then. */
const MAX_ENTRIES = 1000;
const MAX_DIAGNOSTICS = 100;

const isFlag = (value: unknown) => typeof value === "boolean";
const isRoute = (value: unknown) => typeof value === "string" || isPlainObject(value);
/** The form of settings that an upload does not apply. */
const FORMS: Readonly<Record<string, (value: unknown) => boolean>> = {
  route: isRoute,
  routes: (value) => Array.isArray(value) && value.every(isRoute),
  triggers: (value) => {
    if (!isPlainObject(value)) return false;
    const { crons = [], ...rest } = value;
    const isList = Array.isArray(crons) && crons.every((one) => typeof one === "string");
    return isList && Object.keys(rest).length === 0;
  },
  ...{ workers_dev: isFlag, preview_urls: isFlag, logpush: isFlag, observability: isPlainObject },
};

type Table = Readonly<Record<string, unknown>>;

/** Whether a setting is named like a secret, or its text looks like one. No proof either way. */
export const looksSecret = (name: string, text: unknown): boolean =>
  typeof text === "string" && text !== "" && (SECRET_NAME.test(name) || SECRET_VALUE.test(text));

/**
 * Names in diagnostics come from the file. Somebody may have written a key where a name belongs,
 * so what looks like one is not repeated.
 */
export const shown = (key: string) =>
  /^[$A-Za-z_][A-Za-z0-9_-]{0,99}$/.test(key) && !SECRET_VALUE.test(key) && !OPAQUE.test(key)
    ? key
    : "(unnamed)";

const isDate = (text: string) => {
  const time = Date.parse(`${text}T00:00:00.000Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(text);
};

/**
 * The configuration of one environment, or of the top level if `env` is null, together with
 * everything that is wrong with it. With an error the configuration is null.
 */
export function resolveConfig(
  value: unknown,
  env: string | null,
): { readonly config: ResolvedConfig | null; readonly diagnostics: readonly Diagnostic[] } {
  const diagnostics: Diagnostic[] = [];
  const report = (level: Diagnostic["level"], at: string, what: string) => {
    if (diagnostics.length < MAX_DIAGNOSTICS) diagnostics.push({ level, at, what });
    else if (diagnostics.length === MAX_DIAGNOSTICS) {
      diagnostics.push({ level: "error", at: "/", what: "more is wrong than is listed" });
    }
  };
  const error = (at: string, what: string) => {
    report("error", at, what);
  };
  const stop = () => ({ config: null, diagnostics });

  if (!isPlainObject(value)) {
    error("/", "the configuration is not a table");
    return stop();
  }
  const { env: environments, ...top } = value;
  if (environments !== undefined && !isPlainObject(environments)) error("/env", "not a table");
  let own: Table = top;
  if (env !== null) {
    const found = isPlainObject(environments) && Object.hasOwn(environments, env);
    const table = found ? environments[env] : undefined;
    if (!isPlainObject(table)) {
      error("/env", "the environment is not defined");
      return stop();
    }
    own = table;
  }
  const at = env === null ? "" : `/env/${shown(env)}`;
  for (const [table, where] of env === null
    ? [[top, ""] as const]
    : ([
        [top, ""],
        [own, at],
      ] as const)) {
    for (const key of Object.keys(table)) {
      if (diagnostics.length > MAX_DIAGNOSTICS) break;
      if (key === "account_id") error(`${where}/${key}`, "the account comes from the grant");
      else if (!KNOWN.has(key)) error(`${where}/${shown(key)}`, "this setting is not supported");
      else if (FORMS[key]?.(table[key]) === false) error(`${where}/${key}`, "has the wrong form");
    }
  }

  const pick = (key: string) => own[key] ?? top[key];
  const text = (key: string, pattern: RegExp): string => {
    const found = pick(key);
    if (typeof found === "string" && pattern.test(found)) return found;
    error(`${at}/${key}`, "missing or malformed");
    return "";
  };
  const { bindings: names, previews } = readBindings(own, at, error);
  // Each of them is looked up in the grant later.
  if (names.length + previews.length > MAX_ENTRIES) error(at, `more than ${MAX_ENTRIES} bindings`);
  if (env !== null) {
    const here = new Set(names.map(({ name }) => name));
    for (const { name } of readBindings(top, "", () => undefined).bindings) {
      if (!here.has(name)) {
        error(at, `the binding ${shown(name)} is defined at the top level but not here`);
      }
    }
  }
  const flags = pick("compatibility_flags") ?? [];
  if (!Array.isArray(flags) || flags.some((flag) => typeof flag !== "string")) {
    error(`${at}/compatibility_flags`, "not a list of names");
  }
  const migrations = pick("migrations") ?? [];
  const lastMigration: unknown = Array.isArray(migrations) ? migrations.at(-1) : null;
  const tag = isPlainObject(lastMigration) ? lastMigration["tag"] : null;
  if (lastMigration !== undefined && typeof tag !== "string") {
    error(`${at}/migrations`, "the last migration has no tag");
  }
  const notApplied = APPLIED_ELSEWHERE.filter((key) => pick(key) !== undefined);
  for (const key of notApplied) report("warning", `${at}/${key}`, "an upload does not apply this");

  const base = text("name", /^[a-z0-9][a-z0-9-]{0,62}$/);
  const main = text("main", /^(?!.*\.\.)[A-Za-z0-9_./-]{1,200}\.(js|mjs|ts)$/);
  const compatibilityDate = text("compatibility_date", /^\d{4}-\d{2}-\d{2}$/);
  if (compatibilityDate !== "" && !isDate(compatibilityDate)) {
    error(`${at}/compatibility_date`, "there is no such day");
  }
  if (diagnostics.some(({ level }) => level === "error")) return stop();
  const config: ResolvedConfig = {
    name: env === null || own["name"] !== undefined ? base : `${base}-${env}`,
    ...{ main, compatibilityDate, compatibilityFlags: [...(flags as string[])].sort() },
    bindings: names.toSorted((a, b) => (a.name < b.name ? -1 : 1)),
    previews,
    migrationTag: typeof tag === "string" ? tag : null,
    notApplied,
  };
  return { config, diagnostics };
}

const PREVIEW_OF: Readonly<
  Partial<Record<ConfigBinding["type"], { readonly type: Preview["type"]; readonly field: string }>>
> = {
  kv_namespace: { type: "kv_namespace", field: "preview_id" },
  r2_bucket: { type: "r2_bucket", field: "preview_bucket_name" },
};

function readBindings(
  table: Table,
  at: string,
  error: (at: string, what: string) => void,
): { readonly bindings: readonly ConfigBinding[]; readonly previews: readonly Preview[] } {
  const bindings: ConfigBinding[] = [];
  const previews: Preview[] = [];
  const taken = new Set<string>();
  const add = (where: string, binding: ConfigBinding) => {
    const { name } = binding;
    if (!BINDING_NAME.test(name) || shown(name) !== name) {
      error(where, "a binding has no usable name, or one that looks like a secret");
    } else if (taken.has(name)) error(where, `the binding ${name} is defined twice`);
    else bindings.push(binding);
    taken.add(name);
  };
  const first = <T>(where: string, list: readonly T[]): readonly T[] => {
    if (list.length > MAX_ENTRIES) error(where, `more than ${MAX_ENTRIES} entries`);
    return list.slice(0, MAX_ENTRIES);
  };
  const rows = (key: string, value: unknown, allowed: readonly string[]): readonly Table[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || !value.every(isPlainObject)) {
      error(`${at}/${key}`, "not a list of tables");
      return [];
    }
    const list = first(`${at}/${key}`, value);
    for (const [i, row] of list.entries()) {
      const other = Object.keys(row).find((name) => !allowed.includes(name));
      if (other !== undefined)
        error(`${at}/${key}/${i}/${shown(other)}`, "this setting is not supported");
    }
    return list;
  };
  const field = (row: Table, key: string) => (typeof row[key] === "string" ? row[key] : "");
  const table_ = (key: string, allowed: readonly string[] | null): Table => {
    const found = table[key] === undefined ? {} : table[key];
    if (!isPlainObject(found)) {
      error(`${at}/${key}`, "not a table");
      return {};
    }
    const other = allowed && Object.keys(found).find((name) => !allowed.includes(name));
    if (typeof other === "string") {
      error(`${at}/${key}/${shown(other)}`, "this setting is not supported");
    }
    return found;
  };

  const variables = first(`${at}/vars`, Object.entries(table_("vars", null)));
  for (const [i, [name, text]] of variables.entries()) {
    if (SECRET_NAME.test(name) || (typeof text === "string" && SECRET_VALUE.test(text))) {
      error(`${at}/vars/${shown(name)}`, "looks like a secret; declare it under secrets.required");
    } else if (typeof text !== "string") error(`${at}/vars/${shown(name)}`, "is not text");
    else add(`${at}/vars/${shown(name) === name ? name : i}`, { type: "plain_text", name, text });
  }
  const required = table_("secrets", ["required"])["required"] ?? [];
  if (!Array.isArray(required)) error(`${at}/secrets/required`, "not a list of names");
  else
    for (const [i, name] of first<unknown>(`${at}/secrets/required`, required).entries()) {
      // Anything but text gives an empty name, which is refused.
      add(`${at}/secrets/required/${i}`, {
        type: "secret_text",
        name: typeof name === "string" ? name : "",
      });
    }

  const resources = [
    ["kv_namespaces", "kv_namespace", "binding", "id", ["preview_id"]],
    ["r2_buckets", "r2_bucket", "binding", "bucket_name", ["preview_bucket_name"]],
    ["d1_databases", "d1", "binding", "database_id", ["database_name", "migrations_dir"]],
    ["services", "service", "binding", "service", []],
  ] as const;
  for (const [key, type, name, provider, ignored] of resources) {
    for (const [i, row] of rows(key, table[key], [name, provider, ...ignored]).entries()) {
      const where = `${at}/${key}/${i}`;
      if (field(row, provider) === "") error(`${where}/${provider}`, "missing");
      add(`${where}/${name}`, { type, name: field(row, name), provider: field(row, provider) });
      const other = PREVIEW_OF[type];
      if (other === undefined || row[other.field] === undefined) continue;
      const preview = field(row, other.field);
      if (preview === "") error(`${where}/${other.field}`, "is not text");
      previews.push({ type: other.type, name: field(row, name), provider: preview });
    }
  }
  const queues = table_("queues", ["producers", "consumers"]);
  const producers = rows("queues/producers", queues["producers"], ["binding", "queue"]);
  for (const [i, row] of producers.entries()) {
    const where = `${at}/queues/producers/${i}`;
    if (field(row, "queue") === "") error(`${where}/queue`, "missing");
    const binding = { name: field(row, "binding"), provider: field(row, "queue") };
    add(`${where}/binding`, { type: "queue", ...binding });
  }
  if (queues["consumers"] !== undefined) {
    error(`${at}/queues/consumers`, "plan a consumer as a change of its queue");
  }
  const objects = table_("durable_objects", ["bindings"])["bindings"];
  const classes = rows("durable_objects/bindings", objects, ["name", "class_name"]);
  for (const [i, row] of classes.entries()) {
    const where = `${at}/durable_objects/bindings/${i}`;
    const className = field(row, "class_name");
    if (className === "") error(`${where}/class_name`, "missing");
    add(`${where}/name`, {
      ...{ type: "durable_object_namespace", name: field(row, "name"), className },
    });
  }
  return { bindings, previews };
}

/** The first error as something to throw. */
export function requireConfig(value: unknown, env: string | null): ResolvedConfig {
  const { config, diagnostics } = resolveConfig(value, env);
  const problem = diagnostics.find(({ level }) => level === "error");
  if (config === null || problem !== undefined) {
    throw new ConnectorError("invalid_request", `${problem?.at ?? "/"}: ${problem?.what ?? "?"}`);
  }
  return config;
}
