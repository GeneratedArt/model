import { isPlainObject } from "@generatedart/contracts";
import { ConnectorError, type ResourceRef } from "../../index.ts";
import {
  accountOf,
  accountRef,
  ALIAS,
  allRows,
  defineTool,
  dig,
  findGranted,
  findOne,
  flag,
  instant,
  integer,
  LIST_PROPERTIES,
  listGranted,
  type ListInput,
  listOf,
  listRows,
  oneOf,
  optional,
  manifestReads,
  reference,
  refOf,
  requireSame,
  rows,
  type Session,
  shape,
  text,
  word,
} from "../graph/index.ts";
import { hostname } from "../accounts/index.ts";
import { normalizeEndpoint } from "./endpoint.ts";

export * from "./endpoint.ts";

export const NETWORK_OPERATIONS = [
  ...manifestReads(
    "dns.records.list",
    "dns.records.get",
    "zones.settings.get",
    "rulesets.zone.list",
    "rulesets.zone.get",
    "rulesets.account.list",
    "rulesets.account.get",
    "access.apps.list",
    "access.policies.list",
    "api_shield.configuration.get",
    "api_shield.operations.list",
    "gateway.rules.list",
  ),
];

const RECORD_TYPES = [
  ...["A", "AAAA", "CAA", "CERT", "CNAME", "DNSKEY", "DS", "HTTPS", "LOC", "MX", "NAPTR", "NS"],
  ...["OPENPGPKEY", "PTR", "SMIMEA", "SRV", "SSHFP", "SVCB", "TLSA", "TXT", "URI"],
];
const recordFields = {
  name: hostname,
  type: oneOf(...RECORD_TYPES),
  proxied: optional(flag),
  /** 1 means automatic. */
  ttl: optional(integer(1)),
  modifiedAt: optional({ ...instant, path: "modified_on" }),
};
/** The content, comment and tags are never returned. They can hold tokens and origin addresses. */
const record = shape({ ref: reference, ...recordFields });
export type DnsRecord = ReturnType<typeof record.read>;

function readRecord(item: unknown, ref: ResourceRef): DnsRecord {
  const content = dig(item, "content");
  const structured = isPlainObject(dig(item, "data"));
  if ((typeof content !== "string" || content === "") && !structured) {
    throw new ConnectorError("malformed_response", "a record without content");
  }
  return { ref, ...shape(recordFields).read(item) };
}

export const listDnsRecords = defineTool<ListInput & { zoneAlias: string }, DnsRecord[]>({
  name: "list_dns_records",
  description: "Lists the granted DNS records of one zone, without their content.",
  operations: ["dns.records.list"],
  properties: { zoneAlias: ALIAS, ...LIST_PROPERTIES },
  required: ["zoneAlias"],
  output: listOf(record),
  run: (session, { zoneAlias, ...asked }) =>
    listGranted(
      session,
      {
        operationId: "dns.records.list",
        target: findGranted(session, "zone", zoneAlias),
        kind: "dns_record",
        scopeAlias: zoneAlias,
        rows,
        match: (item) => refOf(session, "dns_record", zoneAlias, dig(item, "id")),
        read: readRecord,
      },
      asked,
    ),
});

export const inspectDnsRecord = defineTool<{ recordAlias: string }, DnsRecord>({
  name: "inspect_dns_record",
  description: "Describes one granted DNS record, without its content.",
  operations: ["dns.records.get"],
  properties: { recordAlias: ALIAS },
  required: ["recordAlias"],
  output: record,
  run: async (session, { recordAlias }) => {
    const ref = findGranted(session, "dns_record", recordAlias);
    const { data } = await session.read("dns.records.get", ref);
    requireSame(session, ref, dig(data, "id"));
    return { data: readRecord(data, ref), items: 1 };
  },
});

/** The only zone settings that are read, with every value we know. */
const SETTINGS = {
  ssl: ["off", "flexible", "full", "strict", "origin_pull"],
  min_tls_version: ["1.0", "1.1", "1.2", "1.3"],
  tls_1_3: ["on", "off", "zrt"],
  always_use_https: ["on", "off"],
  automatic_https_rewrites: ["on", "off"],
  opportunistic_encryption: ["on", "off"],
  security_header: ["on", "off"],
};
const setting = shape({
  setting: oneOf(...Object.keys(SETTINGS)),
  value: oneOf(...new Set(Object.values(SETTINGS).flat())),
  modifiedAt: optional(instant),
});
export type TlsSetting = ReturnType<typeof setting.read>;

export const inspectTlsConfiguration = defineTool<
  { zoneAlias: string },
  { zone: ResourceRef; settings: TlsSetting[] }
>({
  name: "inspect_tls_configuration",
  description: "Reads the encryption settings of one zone.",
  operations: ["zones.settings.get"],
  properties: { zoneAlias: ALIAS },
  required: ["zoneAlias"],
  output: shape({ zone: reference, settings: listOf(setting) }),
  run: async (session, { zoneAlias }) => {
    const zone = findGranted(session, "zone", zoneAlias);
    const settings: TlsSetting[] = [];
    for (const [name, known] of Object.entries(SETTINGS)) {
      await session.part(`setting ${name}`, async () => {
        // Each setting is granted on its own, under the provider's name for it.
        const target: ResourceRef = { ...zone, kind: "zone_setting", alias: name };
        const { data } = await session.read("zones.settings.get", target);
        if (dig(data, "id") !== name) throw new ConnectorError("malformed_response", "setting");
        const enabled = dig(data, "value.strict_transport_security.enabled");
        const value =
          name === "security_header"
            ? flag.read(enabled)
              ? "on"
              : "off"
            : oneOf(...known).read(dig(data, "value"));
        const modifiedAt = optional(instant).read(dig(data, "modified_on"));
        settings.push({ setting: name, value, modifiedAt });
      });
    }
    return { data: { zone, settings }, items: settings.length };
  },
});

const PHASES = [
  "http_request_firewall_custom",
  "http_request_firewall_managed",
  "http_ratelimit",
] as const;
const ACTIONS = [
  ...["block", "challenge", "js_challenge", "managed_challenge", "log", "skip", "execute"],
  ...["score", "rewrite", "set_config", "ddos_dynamic"],
];
const phase = shape({
  scope: oneOf("zone", "account"),
  phase: oneOf(...PHASES),
  /** `absent` means the list was complete and had no ruleset for this phase. */
  state: oneOf("rules", "empty", "absent"),
  version: optional(word),
  /** Counts for each action. Conditions and descriptions are never returned. */
  rules: optional(
    listOf(shape({ action: oneOf(...ACTIONS), enabled: integer(), disabled: integer() })),
  ),
});
export type WafPhase = ReturnType<typeof phase.read>;

function countActions(items: unknown[]): NonNullable<WafPhase["rules"]> {
  const counts = new Map<string, { enabled: number; disabled: number }>();
  for (const item of items) {
    const action = oneOf(...ACTIONS).read(dig(item, "action"));
    const count = counts.get(action) ?? { enabled: 0, disabled: 0 };
    // The provider leaves the flag out when a rule is on.
    count[(optional(flag).read(dig(item, "enabled")) ?? true) ? "enabled" : "disabled"]++;
    counts.set(action, count);
  }
  return [...counts].map(([action, count]) => ({ action, ...count }));
}

export const inspectWafRules = defineTool<
  { zoneAlias: string },
  { zone: ResourceRef; phases: WafPhase[] }
>({
  name: "inspect_waf_rules",
  description:
    "Counts firewall and rate limit rules of a zone and its account by phase and action.",
  operations: [
    ...["rulesets.zone.list", "rulesets.zone.get"],
    ...["rulesets.account.list", "rulesets.account.get"],
  ],
  properties: { zoneAlias: ALIAS },
  required: ["zoneAlias"],
  output: shape({ zone: reference, phases: listOf(phase) }),
  run: async (session, { zoneAlias }) => {
    const zone = findGranted(session, "zone", zoneAlias);
    const inspect = async (scope: "zone" | "account", kind: string): Promise<WafPhase[]> => {
      const target = scope === "zone" ? zone : accountOf(session, zone);
      const listed = await allRows(session, `rulesets.${scope}.list`, target, rows);
      const found: WafPhase[] = [];
      for (const name of PHASES) {
        // Other kinds in the list are building blocks that this phase may or may not use.
        const mine = listed.filter((r) => dig(r, "kind") === kind && dig(r, "phase") === name);
        const [ruleset, ...others] = mine;
        const base = { scope, phase: name, version: null, rules: null };
        if (ruleset === undefined) {
          found.push({ ...base, state: "absent" });
          continue;
        }
        if (others.length > 0) throw new ConnectorError("malformed_response", "two entry points");
        const version = optional(word).read(dig(ruleset, "version"));
        const id = dig(ruleset, "id");
        const rules = await session.part(`rules of ${scope} ${name}`, async () => {
          const granted = refOf(session, "ruleset", target.alias, id);
          if (granted === null) throw new ConnectorError("policy_denied", "ruleset");
          const { data } = await session.read(`rulesets.${scope}.get`, granted);
          requireSame(session, granted, dig(data, "id"));
          // The provider leaves the list out when there are no rules.
          return countActions(dig(data, "rules") === undefined ? [] : rows(data, "rules"));
        });
        const state = rules === null ? "unknown" : rules.length > 0 ? "rules" : "empty";
        found.push({ ...base, version, rules, state });
      }
      return found;
    };
    const own = await session.part("zone rulesets", () => inspect("zone", "zone"));
    const above = await session.part("account rulesets", () => inspect("account", "root"));
    const phases = [...(own ?? []), ...(above ?? [])];
    return { data: { zone, phases }, items: phases.length };
  },
});

const SELECTORS = [
  ...["any_valid_service_token", "auth_context", "auth_method", "azureAD", "certificate"],
  ...["common_name", "device_posture", "email", "email_domain", "email_list", "everyone"],
  ...["external_evaluation", "geo", "github-organization", "group", "gsuite", "ip", "ip_list"],
  ...["login_method", "okta", "saml", "service_token"],
];
const selectors = listOf(oneOf(...SELECTORS));
const policy = shape({
  decision: oneOf("allow", "deny", "non_identity", "bypass"),
  /** What kinds of condition apply. Who or what they name is never returned. */
  include: selectors,
  exclude: selectors,
  require: selectors,
});
export type AccessPolicy = ReturnType<typeof policy.read>;
const appType = oneOf(
  "self_hosted",
  "saas",
  "ssh",
  "vnc",
  "app_launcher",
  "warp",
  "infrastructure",
);

const selectorKinds = (item: unknown, part: string): string[] => {
  const found = dig(item, part);
  if (found === undefined) return [];
  return rows(found).map((selector) => {
    const names = typeof selector === "object" && selector !== null ? Object.keys(selector) : [];
    return oneOf(...SELECTORS).read(names.length === 1 ? names[0] : undefined);
  });
};

export const inspectAccessPolicies = defineTool<
  Pick<ListInput, "limit" | "cursor"> & { applicationAlias: string },
  { ref: ResourceRef; type: ReturnType<typeof appType.read>; policies: AccessPolicy[] }
>({
  name: "inspect_access_policies",
  description: "Shows the policies of one Access application by decision and kind of condition.",
  operations: ["access.apps.list", "access.policies.list"],
  properties: {
    applicationAlias: ALIAS,
    limit: LIST_PROPERTIES.limit,
    cursor: LIST_PROPERTIES.cursor,
  },
  required: ["applicationAlias"],
  output: shape({ ref: reference, type: appType, policies: listOf(policy) }),
  run: async (session, { applicationAlias, ...asked }) => {
    const ref = findGranted(session, "access_app", applicationAlias);
    const type = await session.part("application type", () =>
      findOne(
        session,
        {
          operationId: "access.apps.list",
          target: accountRef(session.context, ref.scopeAlias),
          kind: "access_app",
          scopeAlias: ref.scopeAlias,
          rows,
          match: (item) => refOf(session, "access_app", ref.scopeAlias, dig(item, "id")),
          read: (item) => appType.read(dig(item, "type")),
        },
        ref,
      ),
    );
    const { data, ...rest } = await listRows(
      session,
      {
        operationId: "access.policies.list",
        target: ref,
        noun: "policy",
        rows,
        read: (item): AccessPolicy => ({
          decision: oneOf("allow", "deny", "non_identity", "bypass").read(dig(item, "decision")),
          include: selectorKinds(item, "include"),
          exclude: selectorKinds(item, "exclude"),
          require: selectorKinds(item, "require"),
        }),
      },
      asked,
    );
    return { data: { ref, type: type ?? "unknown", policies: data }, ...rest };
  },
});

const METHODS = ["GET", "POST", "HEAD", "OPTIONS", "PUT", "DELETE", "CONNECT", "PATCH", "TRACE"];
const endpoint = shape({
  method: oneOf(...METHODS),
  host: hostname,
  path: text(/^\/[A-Za-z0-9._~{}/-]*$/, 512),
});
export type ApiEndpoint = ReturnType<typeof endpoint.read>;

export const inspectApiSecurity = defineTool<
  Pick<ListInput, "limit" | "cursor"> & { zoneAlias: string },
  { zone: ResourceRef; sessionIdentifiers: string[] | null; endpoints: ApiEndpoint[] | null }
>({
  name: "inspect_api_security",
  description: "Shows API Shield's saved endpoints and what kinds of session identifier it uses.",
  operations: ["api_shield.configuration.get", "api_shield.operations.list"],
  properties: { zoneAlias: ALIAS, limit: LIST_PROPERTIES.limit, cursor: LIST_PROPERTIES.cursor },
  required: ["zoneAlias"],
  output: shape({
    zone: reference,
    /** Kinds only. The names of headers and cookies are left out. */
    sessionIdentifiers: optional(listOf(oneOf("header", "cookie", "jwt"))),
    endpoints: optional(listOf(endpoint)),
  }),
  run: async (session, { zoneAlias, ...asked }) => {
    const zone = findGranted(session, "zone", zoneAlias);
    const kinds = await session.part("configuration", async () => {
      const { data } = await session.read("api_shield.configuration.get", zone);
      return rows(data, "auth_id_characteristics").map((c) =>
        oneOf("header", "cookie", "jwt").read(dig(c, "type")),
      );
    });
    const page = await session.part("endpoints", () =>
      listRows(
        session,
        {
          operationId: "api_shield.operations.list",
          target: zone,
          noun: "endpoint",
          rows,
          read: (item): ApiEndpoint => ({
            method: oneOf(...METHODS).read(dig(item, "method")),
            host: hostname.read(dig(item, "host")),
            path: normalizeEndpoint(dig(item, "endpoint")),
          }),
        },
        asked,
      ),
    );
    return {
      data: { zone, sessionIdentifiers: kinds, endpoints: page?.data ?? null },
      items: page?.items ?? null,
      next: page?.next ?? null,
    };
  },
});

const gatewayFields = {
  action: oneOf("allow", "block", "isolate", "override", "egress", "resolve", "scan", "noscan"),
  enabled: flag,
  filters: optional(listOf(oneOf("http", "dns", "l4", "egress", "dns_resolver"))),
  precedence: optional(integer()),
};
/** Conditions are only said to exist, because they name people, devices and sites. */
const gatewayRule = shape({
  ref: reference,
  ...gatewayFields,
  hasTraffic: flag,
  hasIdentity: flag,
  hasDevicePosture: flag,
});
export type GatewayRule = ReturnType<typeof gatewayRule.read>;
const has = (item: unknown, key: string): boolean => {
  const value = dig(item, key);
  return typeof value === "string" && value !== "";
};

export const inspectZeroTrust = defineTool<ListInput & { accountAlias: string }, GatewayRule[]>({
  name: "inspect_zero_trust",
  description: "Lists the granted Zero Trust Gateway rules, without their conditions.",
  operations: ["gateway.rules.list"],
  properties: { accountAlias: ALIAS, ...LIST_PROPERTIES },
  required: ["accountAlias"],
  output: listOf(gatewayRule),
  run: (session: Session, { accountAlias, ...asked }) =>
    listGranted(
      session,
      {
        operationId: "gateway.rules.list",
        target: accountRef(session.context, accountAlias),
        kind: "gateway_rule",
        scopeAlias: accountAlias,
        rows,
        match: (item) => refOf(session, "gateway_rule", accountAlias, dig(item, "id")),
        read: (item, ref) => ({
          ref,
          ...shape(gatewayFields).read(item),
          hasTraffic: has(item, "traffic"),
          hasIdentity: has(item, "identity"),
          hasDevicePosture: has(item, "device_posture"),
        }),
      },
      asked,
    ),
});

export const NETWORK_TOOLS = [
  listDnsRecords,
  inspectDnsRecord,
  inspectTlsConfiguration,
  inspectWafRules,
  inspectAccessPolicies,
  inspectApiSecurity,
  inspectZeroTrust,
] as const;
