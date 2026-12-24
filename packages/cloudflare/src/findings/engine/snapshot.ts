import { canonicalize, isTimestamp, type Sha256, structuredDigest } from "@generatedart/contracts";
import {
  type Check,
  compileSchema,
  ConnectorError,
  type Environment,
  ENVIRONMENTS,
  isAlias,
  parseResourceRef,
  RESOURCE_REF_SCHEMA,
  type ResourceRef,
} from "../../core/contracts/index.ts";

/**
 * What a field may hold. Null always means unknown.
 * - `code`: a value from the provider's own vocabulary or a version, never prose.
 * - `alias`: the project's own name for something.
 */
interface FieldTypes {
  flag: boolean;
  code: string;
  codes: readonly string[];
  alias: string;
}
type FieldType = keyof FieldTypes;

/** Everything a rule can look at. An adapter reduces the provider's answers to these fields. */
export const SECTIONS = {
  /** `target` is an alias of the approved origin, or `not_granted`. Never an address. */
  dns_records: { type: "code", proxied: "flag", target: "alias" },
  /** One item per setting: `ssl`, `min_tls_version`, `always_use_https`. */
  zone_settings: { setting: "code", value: "code" },
  /** One item per rule or deployed managed ruleset. */
  waf_rules: { phase: "code", ruleset: "alias", action: "code", enabled: "flag" },
  access_apps: { enabled: "flag" },
  access_policies: { app: "alias", decision: "code", include: "codes", require: "codes" },
  /** One item per saved endpoint. */
  api_operations: { schema: "flag", mitigation: "code" },
  r2_buckets: { managedDomain: "flag" },
  r2_domains: { domain: "alias", enabled: "flag", minTls: "code" },
  workers: { devUrl: "flag" },
  /** `target` is the bound thing: an alias, `not_granted`, or null for a kind without one. */
  worker_bindings: { name: "code", kind: "code", target: "alias" },
  /** Exact versions from an approved lockfile. */
  dependencies: { package: "code", version: "code" },
  /** Known advisories, with every affected version spelled out. */
  advisories: { advisory: "code", package: "code", versions: "codes", severity: "code" },
} as const satisfies Record<string, Record<string, FieldType>>;

export type SectionKind = keyof typeof SECTIONS;
export type Fields<K extends SectionKind> = {
  readonly [F in keyof (typeof SECTIONS)[K]]:
    | ((typeof SECTIONS)[K][F] extends FieldType ? FieldTypes[(typeof SECTIONS)[K][F]] : never)
    | null;
};
export interface Item<K extends SectionKind = SectionKind> {
  readonly resource: ResourceRef;
  readonly fields: Fields<K>;
}

/** `partial` has some items. The last three have none, and none of them means "nothing there". */
export const SECTION_STATES = ["complete", "partial", "denied", "not_entitled", "failed"] as const;
export type SectionState = (typeof SECTION_STATES)[number];

export interface Section<K extends SectionKind = SectionKind> {
  readonly kind: K;
  readonly scopeAlias: string;
  readonly state: SectionState;
  /** The operation that read it, or `local`. */
  readonly operationId: string;
  /** Digest of the receipt of that reading. Null only when nothing was read. */
  readonly receipt: Sha256 | null;
  readonly observedAt: string;
  readonly items: readonly Item<K>[];
}

export interface SecuritySnapshot {
  readonly schema: "security-snapshot/1";
  readonly projectKey: string;
  readonly environment: Environment;
  readonly evidenceClass: "synthetic" | "observed";
  readonly sections: readonly Section[];
}

/** The word an adapter uses for something the project was not granted. */
export const NOT_GRANTED = "not_granted";

const CODE = /^[A-Za-z0-9@][A-Za-z0-9_.@/+-]{0,119}$/;
/** A provider ID or something that looks like a token is not a code. */
const OPAQUE = /[0-9a-f]{32}|[A-Za-z0-9_-]{40}/;
const isCode = (value: unknown): value is string =>
  typeof value === "string" && CODE.test(value) && !OPAQUE.test(value);

const VALID: Record<FieldType, (value: unknown) => boolean> = {
  flag: (value) => typeof value === "boolean",
  code: isCode,
  codes: (value) => Array.isArray(value) && value.length <= 200 && value.every(isCode),
  alias: (value) => value === NOT_GRANTED || isAlias(value),
};

const digest = { type: "string", pattern: "^sha256:[0-9a-f]{64}$" } as const;
const alias = { type: "string", maxLength: 63 } as const;
const closed = (properties: Record<string, object>) => ({
  ...{ type: "object", additionalProperties: false },
  ...{ required: Object.keys(properties), properties },
});

const SHAPE = closed({
  schema: { const: "security-snapshot/1" },
  projectKey: { type: "string", pattern: "^[a-z][a-z0-9-]{0,62}$" },
  environment: { enum: [...ENVIRONMENTS] },
  evidenceClass: { enum: ["synthetic", "observed"] },
  sections: {
    ...{ type: "array", maxItems: 500 },
    items: closed({
      kind: { enum: Object.keys(SECTIONS) },
      scopeAlias: alias,
      state: { enum: [...SECTION_STATES] },
      operationId: { type: "string", pattern: "^[a-z][a-z0-9_.]{1,79}$" },
      receipt: { oneOf: [digest, { type: "null" }] },
      observedAt: { type: "string" },
      items: {
        ...{ type: "array", maxItems: 5000 },
        // The names of the fields depend on the kind, and are checked below.
        items: closed({
          resource: RESOURCE_REF_SCHEMA,
          fields: { type: "object", additionalProperties: true },
        }),
      },
    }),
  },
});
const checkShape: Check<SecuritySnapshot> = compileSchema<SecuritySnapshot>(SHAPE);
const refuse = (rule: string) => new ConnectorError("invalid_request", rule);

/**
 * Reads a snapshot. A wrong structure is refused. A value that is not of its field's type, such
 * as prose, an address or a provider ID, becomes null: unknown, and never a pass.
 */
export function parseSnapshot(value: unknown): SecuritySnapshot {
  const snapshot = checkShape(value);
  const sections = snapshot.sections.map((section, i): Section => {
    const at = `/sections/${i}`;
    if (!isTimestamp(section.observedAt)) throw refuse(`${at}/observedAt: not an instant`);
    if (!isAlias(section.scopeAlias)) throw refuse(`${at}/scopeAlias: not an alias`);
    const hasData = section.state === "complete" || section.state === "partial";
    if (!hasData && section.items.length > 0) throw refuse(`${at}/items: nothing was read`);
    if (hasData && section.receipt === null) throw refuse(`${at}/receipt: evidence is missing`);
    const types: Readonly<Record<string, FieldType>> = SECTIONS[section.kind];
    const items = section.items.map((item, j) => {
      const resource = parseResourceRef(item.resource);
      if (
        resource.environment !== snapshot.environment ||
        resource.scopeAlias !== section.scopeAlias
      ) {
        throw refuse(`${at}/items/${j}/resource: belongs elsewhere`);
      }
      const given = item.fields as Readonly<Record<string, unknown>>;
      if (Object.keys(given).some((name) => !Object.hasOwn(types, name))) {
        throw refuse(`${at}/items/${j}/fields: unknown field`);
      }
      const fields = Object.fromEntries(
        Object.entries(types).map(([name, type]) => {
          const field = given[name];
          return [name, VALID[type](field) ? field : null];
        }),
      );
      return { resource, fields: fields };
    });
    return { ...section, items };
  });
  return { ...snapshot, sections };
}

export const snapshotDigest = (snapshot: SecuritySnapshot): Sha256 =>
  structuredDigest("cloudflare-security-snapshot/v1", snapshot);

/** Items as a set, because a provider may list them in any order. */
export const itemsKey = (section: Section): string =>
  canonicalize(section.items.map((item) => canonicalize(item)).sort());
