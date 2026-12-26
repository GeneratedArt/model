import {
  type ResourceKind,
  type ResourceRef,
  type Context,
  refKey,
} from "../../../src/core/contracts/index.ts";
import { fixtureContext, VirtualClock } from "../../../src/core/fixtures/index.ts";
import {
  evaluate,
  type Fields,
  type Item,
  parseSnapshot,
  type Report,
  type SectionKind,
  type SectionState,
  type SecuritySnapshot,
} from "../../../src/findings/engine/index.ts";
import { parseProfile, RULES, type SecurityProfile } from "../../../src/findings/rules/index.ts";

// An invented project that keeps every requirement. Each test spoils one thing. It is not a
// description of any real system.

export const START = Date.parse("2026-01-10T12:00:00.000Z");
export const HOUR = 3_600_000;
export const iso = (ms: number) => new Date(ms).toISOString();
export const clock = () => new VirtualClock(START);
export const context = (over: Partial<Context> = {}) =>
  fixtureContext({ deadline: iso(START + HOUR), ...over });

export const ref = (kind: ResourceKind, alias: string, scopeAlias = "shop"): ResourceRef => ({
  ...{ kind, alias, scopeAlias, environment: "development" },
});

export const PROFILE: SecurityProfile = parseProfile({
  ...{ schema: "security-profile/1", projectKey: "atlas", environment: "development" },
  ...{ revision: 1, approvedBy: "person:owner", approvedAt: iso(START - 24 * HOUR) },
  zones: [
    {
      ...{ alias: "shop", ssl: "strict", minTls: "1.2", httpsOnly: true },
      dns: [
        { alias: "www", type: "CNAME", proxied: true, target: "web-origin" },
        { alias: "api", type: "A", proxied: true, target: "api-origin" },
        { alias: "mail", type: "MX", proxied: false, target: "mail-host" },
      ],
      waf: [
        { alias: "managed", phase: "http_request_firewall_managed", action: "block" },
        { alias: "owasp", phase: "http_request_firewall_managed", action: "log" },
        { alias: "monitor", phase: "http_request_firewall_custom", action: "skip" },
      ],
      access: [
        {
          ...{ app: "admin", decisions: ["allow"] },
          ...{ include: ["group"], require: ["auth_method"] },
        },
        { app: "metrics", decisions: ["non_identity"], include: ["service_token"], require: [] },
      ],
      api: [
        { endpoint: "create-order", mitigation: "block" },
        { endpoint: "list-orders", mitigation: "log" },
      ],
    },
  ],
  accounts: [
    {
      alias: "main",
      buckets: [
        { alias: "images", managedDomain: false, domains: ["images-site"], minTls: "1.2" },
        { alias: "demo", managedDomain: true, domains: [], minTls: "1.2" },
      ],
      workers: [
        {
          ...{ alias: "shop-api", devUrl: false, secrets: ["PAYMENT_KEY"] },
          bindings: [
            { name: "DB", kind: "d1", target: "orders" },
            { name: "MODE", kind: "plain_text", target: null },
          ],
        },
        { alias: "preview", devUrl: true, secrets: [], bindings: [] },
      ],
      dependencies: true,
    },
  ],
  ...{ severities: [], exceptions: [] },
});

type Rows = {
  [K in SectionKind]: { scope: string; operationId: string; items: Row<K>[] };
};
export type Row<K extends SectionKind = SectionKind> = [
  resource: ResourceRef,
  fields: Fields<K>,
  itemRef?: Item["itemRef"],
];

const managed = "http_request_firewall_managed";
const custom = "http_request_firewall_custom";
export const cleanRows = (): Rows => ({
  dns_records: {
    ...{ scope: "shop", operationId: "dns.records.list" },
    items: [
      [ref("dns_record", "www"), { type: "CNAME", proxied: true, target: "web-origin" }],
      [ref("dns_record", "api"), { type: "A", proxied: true, target: "api-origin" }],
      [ref("dns_record", "mail"), { type: "MX", proxied: false, target: "mail-host" }],
    ],
  },
  zone_settings: {
    ...{ scope: "shop", operationId: "zones.settings.get" },
    items: [
      [ref("zone_setting", "ssl"), { setting: "ssl", value: "strict" }],
      [ref("zone_setting", "min_tls_version"), { setting: "min_tls_version", value: "1.2" }],
      [ref("zone_setting", "always_use_https"), { setting: "always_use_https", value: "on" }],
    ],
  },
  waf_rules: {
    ...{ scope: "shop", operationId: "rulesets.zone.get" },
    items: [
      [
        ref("ruleset", "managed"),
        { phase: managed, ruleset: "managed", action: "block", enabled: true },
      ],
      [ref("ruleset", "owasp"), { phase: managed, ruleset: "owasp", action: "log", enabled: true }],
      [
        ref("ruleset", "monitor"),
        { phase: custom, ruleset: "monitor", action: "skip", enabled: true },
      ],
    ],
  },
  access_apps: {
    ...{ scope: "shop", operationId: "access.apps.list" },
    items: [
      [ref("access_app", "admin"), { enabled: true }],
      [ref("access_app", "metrics"), { enabled: true }],
    ],
  },
  access_policies: {
    ...{ scope: "shop", operationId: "access.policies.list" },
    items: [
      [
        ref("access_policy", "admin-staff"),
        { app: "admin", decision: "allow", include: ["group"], require: ["auth_method"] },
      ],
      [
        ref("access_policy", "metrics-robot"),
        { app: "metrics", decision: "non_identity", include: ["service_token"], require: [] },
      ],
    ],
  },
  api_operations: {
    ...{ scope: "shop", operationId: "api_shield.operations.list" },
    items: [
      [ref("api_shield", "create-order"), { schema: true, mitigation: "block" }],
      [ref("api_shield", "list-orders"), { schema: true, mitigation: "log" }],
    ],
  },
  r2_buckets: {
    ...{ scope: "main", operationId: "r2.public_access.get" },
    items: [
      [ref("r2_bucket", "images", "main"), { managedDomain: false }],
      [ref("r2_bucket", "demo", "main"), { managedDomain: true }],
      [ref("r2_bucket", "backups", "main"), { managedDomain: false }],
    ],
  },
  r2_domains: {
    ...{ scope: "main", operationId: "r2.public_access.get" },
    items: [
      [ref("r2_bucket", "images", "main"), { domain: "images-site", enabled: true, minTls: "1.2" }],
    ],
  },
  workers: {
    ...{ scope: "main", operationId: "workers.script_settings.get" },
    items: [
      [ref("worker", "shop-api", "main"), { devUrl: false }],
      [ref("worker", "preview", "main"), { devUrl: true }],
    ],
  },
  worker_bindings: {
    ...{ scope: "main", operationId: "workers.settings.get" },
    items: [
      [ref("worker", "shop-api", "main"), { name: "DB", kind: "d1", target: "orders" }],
      [ref("worker", "shop-api", "main"), { name: "MODE", kind: "plain_text", target: null }],
      [
        ref("worker", "shop-api", "main"),
        { name: "PAYMENT_KEY", kind: "secret_text", target: null },
      ],
    ],
  },
  dependencies: {
    ...{ scope: "main", operationId: "local" },
    items: [
      [ref("worker", "shop-api", "main"), { package: "router-lib", version: "4.1.0" }],
      [ref("worker", "shop-api", "main"), { package: "@acme/dates", version: "2.0.3" }],
    ],
  },
  advisories: {
    ...{ scope: "main", operationId: "local" },
    items: [
      [
        ref("account", "main", "main"),
        {
          ...{ advisory: "ADV-1", package: "router-lib" },
          ...{ versions: ["3.0.0", "3.0.1"], severity: "high" },
        },
      ],
    ],
  },
});

export interface Spoil {
  /** Changes the rows in place. */
  readonly rows?: (rows: Rows) => void;
  readonly states?: Partial<Record<SectionKind, SectionState>>;
  /** Left out completely. */
  readonly without?: readonly SectionKind[];
  readonly at?: number;
  readonly times?: Partial<Record<SectionKind, number>>;
}

export function snapshot(spoil: Spoil = {}): SecuritySnapshot {
  const rows = cleanRows();
  spoil.rows?.(rows);
  const sections = (Object.keys(rows) as SectionKind[])
    .filter((kind) => spoil.without?.includes(kind) !== true)
    .map((kind) => {
      const { scope, operationId, items } = rows[kind];
      const state = spoil.states?.[kind] ?? "complete";
      const hasData = state === "complete" || state === "partial";
      return {
        ...{ kind, scopeAlias: scope, state, operationId },
        receipt: hasData ? `sha256:${"ab".repeat(32)}` : null,
        observedAt: iso(spoil.times?.[kind] ?? spoil.at ?? START - HOUR),
        items: hasData
          ? items.map(([resource, fields, itemRef]) => ({
              resource,
              fields,
              ...(itemRef === undefined ? {} : { itemRef }),
            }))
          : [],
      };
    });
  return parseSnapshot({
    ...{ schema: "security-snapshot/1", projectKey: "atlas", environment: "development" },
    ...{ evidenceClass: "synthetic", sections },
  });
}

export const report = (
  spoil: Spoil = {},
  profile: SecurityProfile = PROFILE,
  now = START,
): Report => evaluate(snapshot(spoil), profile, RULES, now);

/** One line for each finding, such as `fail cf.tls.ssl_mode zone_setting/ssl ssl_mode_too_weak`. */
export const lines = ({ findings }: Report): string[] =>
  findings
    .map(({ result, rule, resource, condition }) => {
      const [, , kind, alias] = refKey(resource).split("/");
      return `${result} ${rule.id} ${kind ?? ""}/${alias ?? ""} ${condition}`;
    })
    .sort();

/** Changes the fields of one item. */
export function set<K extends SectionKind>(
  kind: K,
  alias: string,
  fields: Partial<Record<keyof Fields<K>, unknown>>,
  nth = 0,
): (rows: Rows) => void {
  return (rows) => {
    const found = rows[kind].items.filter(([resource]) => resource.alias === alias)[nth];
    if (found === undefined) throw new Error(`no ${kind}/${alias}`);
    Object.assign(found[1], fields);
  };
}
export function add<K extends SectionKind>(
  kind: K,
  resource: ResourceRef,
  fields: Record<keyof Fields<K>, unknown>,
  itemRef?: Item["itemRef"],
): (rows: Rows) => void {
  return (rows) => {
    (rows[kind].items as unknown[]).push([resource, fields, itemRef]);
  };
}
export function drop(kind: SectionKind, alias: string, nth = 0): (rows: Rows) => void {
  return (rows) => {
    const { items } = rows[kind];
    const found = items.filter(([resource]) => resource.alias === alias)[nth];
    items.splice(
      items.findIndex((item) => item === found),
      1,
    );
  };
}
