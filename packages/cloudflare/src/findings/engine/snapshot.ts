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
import { MANIFEST } from "../../core/operations/index.ts";

/**
 * What a field may hold. Null always means unknown.
 * - `code`: a value from the provider's own vocabulary or a name of a binding, never prose.
 * - `version`: a version of a package, with three numbers at most. `package`: its name in the registry.
 * - `alias`: the project's own name for something.
 */
interface FieldTypes {
  flag: boolean;
  code: string;
  version: string;
  versions: readonly string[];
  package: string;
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
  dependencies: { package: "package", version: "version" },
  /** Known advisories, with every affected version spelled out. */
  advisories: { advisory: "code", package: "package", versions: "versions", severity: "code" },
} as const satisfies Record<string, Record<string, FieldType>>;

export type SectionKind = keyof typeof SECTIONS;
export type Fields<K extends SectionKind> = {
  readonly [F in keyof (typeof SECTIONS)[K]]:
    | ((typeof SECTIONS)[K][F] extends FieldType ? FieldTypes[(typeof SECTIONS)[K][F]] : never)
    | null;
};
export interface Item<K extends SectionKind = SectionKind> {
  readonly resource: ResourceRef;
  /**
   * `itemRefOf` the provider's ID of this item, null if it has none. It tells apart several items
   * about one resource. Without it, no fix of one of them can be confirmed.
   */
  readonly itemRef?: Sha256 | null;
  readonly fields: Fields<K>;
}

/** `partial` has some items. The last three have none, and none of them means "nothing there". */
export const SECTION_STATES = ["complete", "partial", "denied", "not_entitled", "failed"] as const;
export type SectionState = (typeof SECTION_STATES)[number];

export interface Section<K extends SectionKind = SectionKind> {
  readonly kind: K;
  readonly scopeAlias: string;
  readonly state: SectionState;
  /** The operation of the manifest that read it, or `local`. */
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

/** One dot at most, as in `1.2`, so no address, hostname or e-mail address fits. */
const CODE = /^(?:[A-Za-z0-9][A-Za-z0-9_-]{0,79}|[0-9]\.[0-9])$/;
/** `1.2.3`, and then a release such as `-rc.1` and a build such as `+build.5`. */
const VERSION =
  /^[0-9]{1,8}(?:\.[0-9]{1,8}){0,2}(?:-[A-Za-z][A-Za-z0-9-]{0,29}(?:\.[0-9]{1,8})?)?(?:\+[A-Za-z][A-Za-z0-9-]{0,29}(?:\.[0-9]{1,8})?)?$/;
const PACKAGE = /^(?:@[a-z0-9][a-z0-9._-]{0,59}\/)?[a-z0-9][a-z0-9._-]{0,99}$/i;
const UUID = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i;
/** How keys of well-known providers begin, at the start of any part of a text. */
const KEYS = [
  /(?:^|[^a-z0-9])(?:whsec[_-]|do[opr]_v1_|shp(?:at|ss|ca|pa)_|gh[opsur]_|github_pat_|glpat-|xox[a-z]-|cf(?:ut|at|k)_|aiza|eyj)/i,
  // Followed by a known word, a number or something long. `sk-shop` is a harmless name.
  /(?:^|[^a-z0-9])[spr]k[_-]+(?:(?:live|test|prod|sandbox|proj|ant|or|svcacct|admin|none|lf)[_-]|[0-9]{3}|[a-z0-9]{12})/i,
  // Written exactly like this, because `NPM_TOKEN` and `asia` are harmless.
  /(?:^|[^A-Za-z0-9])(?:npm_[A-Za-z0-9]{8}|A[KS]IA[A-Z0-9]{8})/,
];
/** Four groups of digits, whatever sign stands between them: an address or the number of a card. */
const FOUR_NUMBERS = /(?:^|[^0-9])[0-9]{1,4}(?:[^0-9A-Za-z]{1,3}[0-9]{1,4}){3}(?![0-9])/;
/** Three names with dots, or an ending that only a host has. Only `x.prototype.y` is a package. */
const HOST =
  /^(?!@?[a-z./-]*\.prototype\.[a-z]+$).*\..*\.|\.(?:com|net|org|internal|local|localhost|lan|example)$/i;
/** Where a word goes from letters to digits or from small to capital letters, or back. */
const TURNS = /(?<=[a-z])(?=[A-Z0-9])|(?<=[A-Z])(?=[0-9])|(?<=[0-9])(?=[A-Za-z])/g;
const turns = (text: string) => [...text.matchAll(TURNS)].length;

/**
 * IDs, addresses and keys, as far as their shape shows it. A short random word looks like any
 * other word, so an adapter must not put a secret or a provider ID into a field to begin with.
 */
function isOpaque(text: string): boolean {
  const runs = text.match(/[A-Za-z0-9]{10,}/g) ?? [];
  return (
    KEYS.some((key) => key.test(text)) ||
    UUID.test(text) ||
    FOUR_NUMBERS.test(text) ||
    runs.some(
      (run) =>
        run.length > 30 ||
        /[0-9]{12}/.test(run) ||
        (/[0-9]/.test(run) && /[A-Za-z]/.test(run) && (run.length > 15 || turns(run) > 4)),
    ) ||
    (text.length >= 20 && turns(text) > 5)
  );
}
const matches = (pattern: RegExp) => (value: unknown) =>
  typeof value === "string" && pattern.test(value) && !isOpaque(value);
const isCode = matches(CODE);
const isVersion = matches(VERSION);
const isPackage = matches(PACKAGE);
const listOf = (isOne: (value: unknown) => boolean) => (value: unknown) =>
  Array.isArray(value) && value.length <= 200 && value.every(isOne);

const VALID: Record<FieldType, (value: unknown) => boolean> = {
  flag: (value) => typeof value === "boolean",
  code: isCode,
  codes: listOf(isCode),
  version: isVersion,
  versions: listOf(isVersion),
  package: (value) => isPackage(value) && !HOST.test(value as string),
  alias: (value) => value === NOT_GRANTED || (isAlias(value) && !isOpaque(value)),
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
        items: {
          ...{ type: "object", additionalProperties: false, required: ["resource", "fields"] },
          properties: {
            resource: RESOURCE_REF_SCHEMA,
            itemRef: { oneOf: [digest, { type: "null" }] },
            fields: { type: "object", additionalProperties: true },
          },
        },
      },
    }),
  },
});
const checkShape: Check<SecuritySnapshot> = compileSchema<SecuritySnapshot>(SHAPE);
const refuse = (rule: string) => new ConnectorError("invalid_request", rule);

/** What can have read a section. Free text would be a way for a name or an ID to get in. */
const READS = new Set([
  "local",
  ...MANIFEST.list()
    .filter(({ descriptor }) => descriptor.risk === "READ")
    .map(({ descriptor }) => descriptor.id),
]);

/**
 * Reads a snapshot. A wrong structure is refused. A value that is not of its field's type, such
 * as prose, an address or a provider ID, becomes null: unknown, and never a pass.
 */
export function parseSnapshot(value: unknown): SecuritySnapshot {
  const snapshot = checkShape(value);
  const sections = snapshot.sections.map((section, i): Section => {
    const at = `/sections/${i}`;
    if (!isTimestamp(section.observedAt)) throw refuse(`${at}/observedAt: not an instant`);
    if (!READS.has(section.operationId)) throw refuse(`${at}/operationId: not a known reading`);
    if (!isAlias(section.scopeAlias) || isOpaque(section.scopeAlias))
      throw refuse(`${at}/scopeAlias: not an alias`);
    const hasData = section.state === "complete" || section.state === "partial";
    if (!hasData && section.items.length > 0) throw refuse(`${at}/items: nothing was read`);
    if (hasData && section.receipt === null) throw refuse(`${at}/receipt: evidence is missing`);
    const types: Readonly<Record<string, FieldType>> = SECTIONS[section.kind];
    const items = section.items.map((item, j) => {
      const resource = parseResourceRef(item.resource);
      if (isOpaque(resource.alias)) throw refuse(`${at}/items/${j}/resource: not an alias`);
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
      return { ...item, resource, fields };
    });
    return { ...section, items };
  });
  return { ...snapshot, sections };
}

/** For adapters: tells items apart, and does not show the provider's ID. */
export const itemRefOf = (projectKey: string, kind: SectionKind, providerId: string): Sha256 =>
  structuredDigest("cloudflare-snapshot-item/v1", [projectKey, kind, providerId]);

export const snapshotDigest = (snapshot: SecuritySnapshot): Sha256 =>
  structuredDigest("cloudflare-security-snapshot/v1", snapshot);

/** Items as a set, because a provider may list them in any order. */
export const itemsKey = (section: Section): string =>
  canonicalize(section.items.map((item) => canonicalize(item)).sort());
