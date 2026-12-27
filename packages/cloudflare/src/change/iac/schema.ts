import { isPlainObject } from "@generatedart/contracts";
import { ConnectorError } from "../../core/contracts/index.ts";
import { shown } from "../workers/index.ts";

// The settings that a provider has, read from what `terraform providers schema -json` and
// `pulumi package get-schema` print. It is data of a registered file. No provider is loaded.

type Table = Readonly<Record<string, unknown>>;
type Tool = "terraform" | "pulumi";

interface Setting {
  readonly isRequired: boolean;
  readonly isSecret: boolean;
  /** What is inside. Null if that is not described, such as for a text or a plain map. */
  readonly inside: (() => Settings) | null;
  /** Whether the names of the value are keys that anybody can choose. */
  readonly isMap: boolean;
}
type Settings = ReadonlyMap<string, Setting>;

/** Settings by type of resource. A Terraform data source has `data.` before its type. */
export type ProviderSchema = ReadonlyMap<string, Settings>;

const malformed = () => new ConnectorError("invalid_request", "the provider schema is malformed");
const table = (value: unknown): Table => {
  if (isPlainObject(value)) return value;
  throw malformed();
};
const entries = (value: unknown): [string, Table][] =>
  value === undefined ? [] : Object.entries(table(value)).map(([key, one]) => [key, table(one)]);

export const TERRAFORM_PROVIDER = "registry.terraform.io/cloudflare/cloudflare";

function terraformBlock(block: Table): Settings {
  const settings = new Map<string, Setting>();
  for (const [name, one] of entries(block["attributes"])) {
    const nested = one["nested_type"] === undefined ? null : table(one["nested_type"]);
    settings.set(name, {
      ...{ isRequired: one["required"] === true, isSecret: one["sensitive"] === true },
      inside: nested && (() => terraformBlock(nested)),
      isMap: nested?.["nesting_mode"] === "map",
    });
  }
  for (const [name, one] of entries(block["block_types"])) {
    const inner = table(one["block"]);
    settings.set(name, {
      ...{ isRequired: Number(one["min_items"] ?? 0) > 0, isSecret: false },
      ...{ inside: () => terraformBlock(inner), isMap: one["nesting_mode"] === "map" },
    });
  }
  return settings;
}

function terraform(root: Table): ProviderSchema {
  const all = table(root["provider_schemas"]);
  if (!/^1\.\d+$/.test(String(root["format_version"])) || !Object.hasOwn(all, TERRAFORM_PROVIDER)) {
    throw malformed();
  }
  const ours = table(all[TERRAFORM_PROVIDER]);
  const read = (key: string, prefix: string) =>
    entries(ours[key]).map(
      ([type, one]) => [`${prefix}${type}`, terraformBlock(table(one["block"]))] as const,
    );
  return new Map([...read("resource_schemas", ""), ...read("data_source_schemas", "data.")]);
}

const TYPES = "#/types/";

function pulumi(root: Table, version: string): ProviderSchema {
  if (root["name"] !== "cloudflare" || root["version"] !== version) {
    throw new ConnectorError("invalid_request", "the schema is of another provider or version");
  }
  const types = new Map(entries(root["types"]));
  const settingsOf = (properties: unknown, required: unknown): Settings => {
    if (required !== undefined && !Array.isArray(required)) throw malformed();
    return new Map(
      entries(properties).map(([name, one]) => {
        const isMap = one["additionalProperties"] !== undefined;
        const inner = table(one["items"] ?? one["additionalProperties"] ?? one);
        return [
          name,
          {
            isRequired: required?.includes(name) === true,
            isSecret: one["secret"] === true || inner["secret"] === true,
            ...{ inside: insideOf(inner), isMap },
          },
        ];
      }),
    );
  };
  const insideOf = (one: Table): (() => Settings) | null => {
    // A choice between types, or a list in a list, would hide what is inside.
    if (one["oneOf"] !== undefined || one["items"] !== undefined) {
      throw new ConnectorError("invalid_request", "the provider schema has a form not known here");
    }
    const ref = one["$ref"];
    if (typeof ref !== "string" || !ref.startsWith(TYPES)) return null;
    const type = types.get(ref.slice(TYPES.length).replaceAll("%2F", "/"));
    if (type === undefined) throw malformed();
    // Types can hold themselves, so they are only read when a value goes there.
    return type["type"] === "object"
      ? () => settingsOf(type["properties"], type["required"])
      : null;
  };
  return new Map(
    entries(root["resources"]).map(([type, one]) => [
      type,
      settingsOf(one["inputProperties"], one["requiredInputs"]),
    ]),
  );
}

export const readSchema = (tool: Tool, root: unknown, version: string): ProviderSchema =>
  tool === "terraform" ? terraform(table(root)) : pulumi(table(root), version);

export interface Findings {
  readonly problems: ReadonlySet<string>;
  /** Whether it sets something that the provider calls secret. */
  readonly hasSecret: boolean;
}

/**
 * Compares the settings of one resource with the schema. `mark` says what stands in place of a
 * value: nothing, a hidden one, one that is not known yet, or null for a real one.
 */
export function checkSettings(
  settings: Settings,
  value: Table,
  options: {
    readonly mark: (value: unknown) => "none" | "hidden" | "pending" | null;
    /** Names that the tool adds itself. */
    readonly ignore: readonly string[];
    /** Settings of the resource that are not known yet. */
    readonly unknown: readonly string[];
    /** Refuses the whole export. */
    readonly unclean: () => Error;
  },
): Findings {
  const { mark, ignore, unclean } = options;
  const problems = new Set<string>();
  let hasSecret = false;
  const visit = (known: Settings, given: Table, unknown: readonly string[] | null): void => {
    for (const [name, one] of Object.entries(given)) {
      const setting = known.get(name);
      const kind = mark(one);
      if (setting === undefined) {
        if (!ignore.includes(name) && kind !== "none") {
          problems.add(`the provider does not know its setting ${shown(name)}`);
        }
        continue;
      }
      if (setting.isSecret) {
        if (kind === null) throw unclean();
        hasSecret ||= kind === "hidden";
      }
      if (kind !== null || setting.inside === null) continue;
      const inside = setting.inside();
      const inner = Array.isArray(one)
        ? one
        : setting.isMap && isPlainObject(one)
          ? Object.values(one)
          : [one];
      const form = `its setting ${shown(name)} has another form than the provider wants`;
      // A list in a list is wrong, and a secret could still be in it.
      if (inner.some(Array.isArray)) problems.add(form);
      for (const each of inner.flat(Infinity)) {
        if (isPlainObject(each)) visit(inside, each, unknown?.includes(name) === false ? [] : null);
        else if (mark(each) === null) problems.add(form);
      }
    }
    // Something in here is not known yet, and nothing says what.
    if (unknown === null) return;
    for (const [name, { isRequired }] of known) {
      const isThere = mark(given[name]) !== "none" || unknown.includes(name);
      if (isRequired && !isThere) problems.add(`it does not set ${shown(name)}, which is required`);
    }
  };
  visit(settings, value, options.unknown);
  return { problems, hasSecret };
}
