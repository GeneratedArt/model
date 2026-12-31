import { isIPv4, isIPv6 } from "node:net";
import { structuredDigest } from "@generatedart/contracts";
import {
  ConnectorError,
  parseResourceRef,
  refKey,
  type ResourceRef,
} from "../../core/contracts/index.ts";
import type { Json, JsonObject, Plan, Reader } from "../planner/index.ts";

/**
 * Everything a network change may refer to. A maintainer reviews it like code. A request only
 * picks aliases from it, so it cannot bring a hostname, an address, a person or an expression.
 */
export interface NetworkPolicy {
  /**
   * Random text of at least 32 characters. It goes into the digests by which a plan names the
   * entries it uses, so that nobody can find an address by trying all of them.
   */
  readonly salt: string;
  /** One DNS record each: a name relative to the zone, `@` for the zone itself, and a type. */
  readonly records: readonly {
    readonly ref: ResourceRef;
    readonly label: string;
    readonly type: RecordType;
  }[];
  readonly targets: readonly {
    readonly alias: string;
    readonly type: RecordType;
    readonly value: string;
  }[];
  readonly routes: readonly {
    readonly ref: ResourceRef;
    readonly label: string;
    /** For example `/api/*`. */
    readonly path: string;
    /** Alias of the account that has the Workers. */
    readonly account: string;
  }[];
  readonly domains: readonly {
    readonly ref: ResourceRef;
    readonly label: string;
    /** Alias of the zone. */
    readonly zone: string;
  }[];
  readonly audiences: readonly {
    readonly alias: string;
    readonly type: AudienceType;
    readonly value: string;
  }[];
  readonly wafRules: readonly {
    readonly alias: string;
    readonly action: "block" | "managed_challenge" | "js_challenge" | "log";
    readonly expression: string;
    readonly description: string;
  }[];
}

export type RecordType = "A" | "AAAA" | "CNAME" | "TXT";
export const AUDIENCE_FIELDS = {
  email: "email",
  email_domain: "domain",
  group: "id",
  ip: "ip",
} as const;
export type AudienceType = keyof typeof AUDIENCE_FIELDS;

const LABEL = /^(@|_?[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\._?[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*)$/;
const HOST = /^(?=.{4,253}$)([a-z0-9_]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const PATH = /^\/[A-Za-z0-9/_.-]*\*?$/;

/** Not reachable from the Internet, or not one host. A record for one leads nowhere good. */
function isPublicAddress(value: string): boolean {
  if (isIPv4(value)) {
    const [a = 0, b = 0] = value.split(".").map(Number);
    return !(
      [0, 10, 127].includes(a) ||
      a >= 224 ||
      (a === 100 && b >= 64 && b < 128) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b < 32) ||
      (a === 192 && (b === 168 || b === 0)) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  // Global unicast is 2000::/3. Addresses for documentation start with 2001:db8.
  return isIPv6(value) && /^[23][0-9a-f]{3}:/i.test(value) && !/^2001:0?db8:/i.test(value);
}

function isValue(type: RecordType, value: string): boolean {
  if (type === "A") return isIPv4(value) && isPublicAddress(value);
  if (type === "AAAA") return isIPv6(value) && isPublicAddress(value);
  if (type === "CNAME") return HOST.test(value);
  return /^[\x20-\x7e]{1,2000}$/.test(value);
}

/** What the provider returns for the same value may be written differently. */
export function normal(type: RecordType, value: unknown): string {
  const text = typeof value === "string" ? value : "";
  if (type === "TXT") return text.replace(/^"([\s\S]*)"$/, "$1");
  // One address has many spellings. A URL keeps the shortest.
  if (type === "AAAA" && URL.canParse(`http://[${text}]`)) {
    return new URL(`http://[${text}]`).hostname.slice(1, -1);
  }
  return text.toLowerCase().replace(/\.$/, "");
}

type Entry =
  | { readonly use: "target"; readonly entry: NetworkPolicy["targets"][number] }
  | { readonly use: "audience"; readonly entry: NetworkPolicy["audiences"][number] }
  | { readonly use: "rule"; readonly entry: NetworkPolicy["wafRules"][number] }
  | {
      readonly use: "name";
      readonly entry: NetworkPolicy["records" | "routes" | "domains"][number];
    };

/**
 * The name of an output that stands for a policy entry. It holds a digest of everything the
 * entry says, its zone and account included, so an entry that was edited after the approval has
 * another name, and nothing is sent.
 */
export function pinned({ salt }: NetworkPolicy, { use, entry }: Entry): string {
  const digest = structuredDigest("network-policy-entry/v1", { salt, use, entry });
  return `${use}${use === "name" ? "" : `:${entry.alias}`}@${digest.slice(7, 23)}`;
}

/**
 * What the aliases in a plan stand for, for the person who approves it. The values are private,
 * so they are not in the plan. Refuses if an entry is not the one the plan was made with.
 */
export function valuesOf(
  policy: NetworkPolicy,
  plan: Pick<Plan, "steps">,
): readonly { readonly alias: string; readonly type: string; readonly value: string }[] {
  const entries = new Map(
    [
      ...policy.targets.map((entry) => ({ use: "target", entry }) as const),
      ...policy.audiences.map((entry) => ({ use: "audience", entry }) as const),
    ].map((one) => [pinned(policy, one), one.entry]),
  );
  const outputs = new Set<string>();
  const visit = (value: Json): void => {
    if (value === null || typeof value !== "object") return;
    const { $see, output } = value as JsonObject;
    if (typeof $see === "string" && typeof output === "string") outputs.add(output);
    else Object.values(value as JsonObject).forEach(visit);
  };
  for (const step of plan.steps) visit(step.body);
  return [...outputs]
    .filter((output) => /^(target|audience):/.test(output))
    .map((output) => {
      const entry = entries.get(output);
      if (entry === undefined) {
        throw new ConnectorError("plan_mismatch", "the network policy changed since the plan");
      }
      return { alias: entry.alias, type: entry.type, value: entry.value };
    });
}

/** Checks a policy once. A mistake in it is a mistake in the configuration, so it throws. */
export function checkPolicy(policy: NetworkPolicy): NetworkPolicy {
  const need = (condition: boolean, what: string) => {
    if (!condition) throw new TypeError(`network policy: ${what}`);
  };
  const unique = (values: readonly string[], what: string) => {
    need(new Set(values).size === values.length, `${what} is listed twice`);
  };
  const { records, targets, routes, domains, audiences, wafRules } = policy;
  need(typeof policy.salt === "string" && policy.salt.length >= 32, "the salt is too short");
  for (const { ref, label, type } of records) {
    need(parseResourceRef(ref).kind === "dns_record", "a record has another kind");
    need(LABEL.test(label), "a record has an unusable name");
    need(type !== "CNAME" || !label.startsWith("_"), "a CNAME for a service name is not planned");
  }
  for (const { type, value } of targets)
    need(isValue(type, value), `a target is no public ${type}`);
  for (const { ref, label, path } of routes) {
    need(parseResourceRef(ref).kind === "worker_route", "a route has another kind");
    need(LABEL.test(label) && PATH.test(path), "a route has an unusable pattern");
  }
  for (const { ref, label } of domains) {
    need(parseResourceRef(ref).kind === "worker_domain", "a domain has another kind");
    need(LABEL.test(label), "a domain has an unusable name");
  }
  for (const { type, value } of audiences) {
    need(Object.hasOwn(AUDIENCE_FIELDS, type) && value !== "", "an audience is not supported");
    // 0.0.0.0/0 and the like are everybody.
    need(!/\/[0-7]$/.test(value), "an audience is too wide");
  }
  for (const { expression } of wafRules) {
    need(/^\(.+ .+\)$/.test(expression.trim()), "a rule needs a condition in brackets");
  }
  unique(
    [...records, ...routes, ...domains].map(({ ref }) => refKey(ref)),
    "a resource",
  );
  unique(
    records.map(({ ref, label, type }) => `${ref.environment} ${ref.scopeAlias} ${label} ${type}`),
    "a DNS record",
  );
  unique(
    targets.map(({ alias }) => alias),
    "a target",
  );
  unique(
    audiences.map(({ alias }) => alias),
    "an audience",
  );
  // Reading back could not tell two names for one value apart.
  unique(
    targets.map(({ type, value }) => `${type} ${normal(type, value)}`),
    "the value of a target",
  );
  unique(
    audiences.map(({ type, value }) => `${type} ${value.toLowerCase()}`),
    "the value of an audience",
  );
  unique(
    wafRules.map(({ alias }) => alias),
    "a rule",
  );
  return structuredClone(policy);
}

/** What the policy says about a resource. Everything else is refused. */
export function registered<T extends { readonly ref: ResourceRef }>(
  list: readonly T[],
  target: ResourceRef,
): T {
  const found = list.find(({ ref }) => refKey(ref) === refKey(target));
  if (found === undefined) {
    throw new ConnectorError("policy_denied", "this resource is not in the network policy");
  }
  return found;
}

/** A Worker that a request names has to be in the caller's grant. */
export function requireGranted(isGranted: (ref: ResourceRef) => boolean, ref: ResourceRef): void {
  if (!isGranted(ref))
    throw new ConnectorError("policy_denied", "the Worker or its version is not granted");
}

export function byAlias<T extends { readonly alias: string }>(
  list: readonly T[],
  alias: string,
): T {
  const found = list.find((one) => one.alias === alias);
  if (found === undefined) {
    throw new ConnectorError("policy_denied", "this alias is not in the network policy");
  }
  return found;
}

/** The full name of a label in a granted zone. */
export async function hostname(reader: Reader, zone: ResourceRef, label: string): Promise<string> {
  const { name, id } = (await reader.read("zones.get", zone)) as { name?: unknown; id?: unknown };
  if (
    id !== undefined &&
    (typeof id !== "string" || reader.aliasOf("zone", zone.scopeAlias, id) !== zone.alias)
  )
    throw new ConnectorError("malformed_response", "the provider returned another zone");
  if (typeof name !== "string" || !HOST.test(name)) {
    throw new ConnectorError("malformed_response", "the zone has no usable name");
  }
  return label === "@" ? name : `${label}.${name}`;
}
