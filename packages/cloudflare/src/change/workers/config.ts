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

export interface ResolvedConfig {
  readonly name: string;
  readonly main: string;
  readonly compatibilityDate: string;
  readonly compatibilityFlags: readonly string[];
  readonly bindings: readonly ConfigBinding[];
  /** Tag of the last Durable Object migration. Null when there is none. */
  readonly migrationTag: string | null;
  /** Parts of the file that a Worker upload does not apply. */
  readonly notApplied: readonly string[];
}

export interface Diagnostic {
  readonly level: "error" | "warning";
  /** Where, as a path of known keys. */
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
const SECRET_VALUE =
  /:\/\/[^/\s@]*:[^/\s@]+@|-----BEGIN|^(sk|rk|whsec|gh[a-z]|github_pat|xox[a-z]|AKIA|eyJ)[\w-]{12}/;
const BINDING_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;

type Table = Readonly<Record<string, unknown>>;

/** Whether a setting is named like a secret, or its text looks like one. No proof either way. */
export const looksSecret = (name: string, text: unknown): boolean =>
  typeof text === "string" && text !== "" && (SECRET_NAME.test(name) || SECRET_VALUE.test(text));

/** Key names in diagnostics come from the file, so odd ones are not repeated. */
export const shown = (key: string) =>
  /^[$A-Za-z][A-Za-z0-9_-]{0,40}$/.test(key) && !SECRET_VALUE.test(key) ? key : "(unnamed)";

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
    diagnostics.push({ level, at, what });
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
      if (key === "account_id") error(`${where}/${key}`, "the account comes from the grant");
      else if (!KNOWN.has(key)) error(`${where}/${shown(key)}`, "this setting is not supported");
    }
  }

  const pick = (key: string) => own[key] ?? top[key];
  const text = (key: string, pattern: RegExp): string => {
    const found = pick(key);
    if (typeof found === "string" && pattern.test(found)) return found;
    error(`${at}/${key}`, "missing or malformed");
    return "";
  };
  const names = readBindings(own, at, error);
  if (env !== null) {
    const expected = readBindings(top, "", () => undefined);
    for (const { name } of expected) {
      if (!names.some((binding) => binding.name === name)) {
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
  if (diagnostics.some(({ level }) => level === "error")) return stop();
  const config: ResolvedConfig = {
    name: env === null || own["name"] !== undefined ? base : `${base}-${env}`,
    ...{ main, compatibilityDate, compatibilityFlags: [...(flags as string[])].sort() },
    bindings: names.toSorted((a, b) => (a.name < b.name ? -1 : 1)),
    migrationTag: typeof tag === "string" ? tag : null,
    notApplied,
  };
  return { config, diagnostics };
}

function readBindings(
  table: Table,
  at: string,
  error: (at: string, what: string) => void,
): ConfigBinding[] {
  const bindings: ConfigBinding[] = [];
  const add = (where: string, binding: ConfigBinding) => {
    if (!BINDING_NAME.test(binding.name)) error(where, "a binding has no usable name");
    else if (bindings.some(({ name }) => name === binding.name)) {
      error(where, `the binding ${binding.name} is defined twice`);
    } else bindings.push(binding);
  };
  const rows = (key: string, value: unknown, allowed: readonly string[]): Table[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || !value.every(isPlainObject)) {
      error(`${at}/${key}`, "not a list of tables");
      return [];
    }
    for (const row of value) {
      const other = Object.keys(row).find((name) => !allowed.includes(name));
      if (other !== undefined)
        error(`${at}/${key}/${shown(other)}`, "this setting is not supported");
    }
    return value;
  };
  const field = (row: Table, key: string) => (typeof row[key] === "string" ? row[key] : "");
  const table_ = (key: string): Table => {
    const found = table[key] ?? {};
    if (isPlainObject(found)) return found;
    error(`${at}/${key}`, "not a table");
    return {};
  };

  for (const [name, text] of Object.entries(table_("vars"))) {
    if (SECRET_NAME.test(name) || (typeof text === "string" && SECRET_VALUE.test(text))) {
      error(`${at}/vars/${shown(name)}`, "looks like a secret; declare it under secrets.required");
    } else if (typeof text !== "string") error(`${at}/vars/${shown(name)}`, "is not text");
    else add(`${at}/vars`, { type: "plain_text", name, text });
  }
  const required = table_("secrets")["required"] ?? [];
  if (!Array.isArray(required)) error(`${at}/secrets/required`, "not a list of names");
  else
    for (const name of required) add(`${at}/secrets`, { type: "secret_text", name: String(name) });

  const resources = [
    ["kv_namespaces", "kv_namespace", "binding", "id", ["preview_id"]],
    ["r2_buckets", "r2_bucket", "binding", "bucket_name", ["preview_bucket_name"]],
    ["d1_databases", "d1", "binding", "database_id", ["database_name", "migrations_dir"]],
    ["services", "service", "binding", "service", []],
  ] as const;
  for (const [key, type, name, provider, ignored] of resources) {
    for (const row of rows(key, table[key], [name, provider, ...ignored])) {
      if (field(row, provider) === "") error(`${at}/${key}/${provider}`, "missing");
      add(`${at}/${key}`, { type, name: field(row, name), provider: field(row, provider) });
    }
  }
  const queues = table_("queues");
  for (const row of rows("queues/producers", queues["producers"], ["binding", "queue"])) {
    if (field(row, "queue") === "") error(`${at}/queues/producers/queue`, "missing");
    const binding = { name: field(row, "binding"), provider: field(row, "queue") };
    add(`${at}/queues/producers`, { type: "queue", ...binding });
  }
  if (queues["consumers"] !== undefined) {
    error(`${at}/queues/consumers`, "plan a consumer as a change of its queue");
  }
  const objects = table_("durable_objects")["bindings"];
  for (const row of rows("durable_objects/bindings", objects, ["name", "class_name"])) {
    const className = field(row, "class_name");
    if (className === "") error(`${at}/durable_objects/bindings/class_name`, "missing");
    add(`${at}/durable_objects/bindings`, {
      ...{ type: "durable_object_namespace", name: field(row, "name"), className },
    });
  }
  return bindings;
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
