import {
  ALIAS_SCHEMA,
  compileSchema,
  ConnectorError,
  ENVIRONMENTS,
  RESOURCE_REF_SCHEMA,
  type ResourceRef,
} from "../../core/contracts/index.ts";
import { type ProfileBase, SEVERITIES, type Values } from "../engine/index.ts";
import { isTimestamp } from "@generatedart/contracts";

/**
 * What a project requires. Null means that nothing is required, so nothing is checked, and the
 * report says so. Every rule compares with this and never with a general idea of good practice.
 */
export interface SecurityProfile extends ProfileBase {
  readonly schema: "security-profile/1";
  readonly revision: number;
  /** The person who decided it. */
  readonly approvedBy: string;
  readonly approvedAt: string;
  readonly zones: readonly ZoneProfile[];
  readonly accounts: readonly AccountProfile[];
  readonly exceptions: readonly Exception[];
}

export interface ZoneProfile {
  readonly alias: string;
  readonly ssl: "full" | "strict" | null;
  readonly minTls: TlsVersion | null;
  readonly httpsOnly: true | null;
  /** All records that should exist. */
  readonly dns: readonly DnsRequirement[] | null;
  /** Rulesets that must be active, and the only rules that may skip others. */
  readonly waf: readonly WafRequirement[] | null;
  readonly access: readonly AccessRequirement[] | null;
  readonly api: readonly ApiRequirement[] | null;
}
export const TLS_VERSIONS = ["1.0", "1.1", "1.2", "1.3"] as const;
export type TlsVersion = (typeof TLS_VERSIONS)[number];
export interface DnsRequirement {
  readonly alias: string;
  readonly type: string;
  readonly proxied: boolean;
  /** Alias of the approved origin. */
  readonly target: string;
}
export interface WafRequirement {
  readonly alias: string;
  readonly phase: string;
  readonly action: string;
}
export interface AccessRequirement {
  readonly app: string;
  readonly decisions: readonly string[];
  /** Kinds of rules that may let somebody in, such as `group`. */
  readonly include: readonly string[];
  /** Kinds that every policy must also require, such as `auth_method`. */
  readonly require: readonly string[];
}
export interface ApiRequirement {
  readonly endpoint: string;
  readonly mitigation: "log" | "block";
}

export interface AccountProfile {
  readonly alias: string;
  /** Exceptions from private. A bucket that is not listed must not be public. */
  readonly buckets: readonly BucketRequirement[] | null;
  readonly workers: readonly WorkerRequirement[] | null;
  /** Whether the approved lockfile is compared with known advisories. */
  readonly dependencies: true | null;
}
export interface BucketRequirement {
  readonly alias: string;
  readonly managedDomain: boolean;
  readonly domains: readonly string[];
  readonly minTls: TlsVersion;
}
export interface WorkerRequirement {
  readonly alias: string;
  readonly devUrl: boolean;
  /** Names that must be bound as secrets. Never a value. */
  readonly secrets: readonly string[];
  readonly bindings: readonly BindingRequirement[];
}
export interface BindingRequirement {
  readonly name: string;
  readonly kind: string;
  /** Null for a kind that points at nothing, such as `plain_text`. */
  readonly target: string | null;
}

/** A known deviation that a person answers for. It ends. */
export interface Exception {
  readonly ruleId: string;
  readonly resource: ResourceRef;
  readonly condition: string;
  /** The values that are accepted, as the finding shows them. Any other value stays open. */
  readonly actual: Values;
  readonly owner: string;
  readonly reason: string;
  readonly evidenceRef: string;
  readonly approvedAt: string;
  readonly expiresAt: string;
}

const closed = (properties: Record<string, object>) => ({
  ...{ type: "object", additionalProperties: false },
  ...{ required: Object.keys(properties), properties },
});
const list = (items: object, maxItems = 500) => ({ type: "array", maxItems, items });
const orNull = (schema: object) => ({ oneOf: [schema, { type: "null" }] });
const code = { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$" };
const reason = { type: "string", pattern: "^[a-z][a-z0-9_]{0,63}$" };
const person = { type: "string", pattern: "^[a-z][a-z0-9:_-]{0,126}$" };
const time = { type: "string" };
const yes = { const: true };
const flag = { type: "boolean" };
const tls = { enum: [...TLS_VERSIONS] };

const check = compileSchema<SecurityProfile>(
  closed({
    schema: { const: "security-profile/1" },
    projectKey: { type: "string", pattern: "^[a-z][a-z0-9-]{0,62}$" },
    environment: { enum: [...ENVIRONMENTS] },
    revision: { type: "integer", minimum: 1 },
    ...{ approvedBy: person, approvedAt: time },
    zones: list(
      closed({
        alias: ALIAS_SCHEMA,
        ssl: { enum: ["full", "strict", null] },
        minTls: orNull(tls),
        httpsOnly: orNull(yes),
        dns: orNull(
          list(closed({ alias: ALIAS_SCHEMA, type: code, proxied: flag, target: ALIAS_SCHEMA })),
        ),
        waf: orNull(list(closed({ alias: ALIAS_SCHEMA, phase: code, action: code }))),
        access: orNull(
          list(
            closed({
              ...{ app: ALIAS_SCHEMA, decisions: list(code, 10) },
              ...{ include: list(code, 40), require: list(code, 40) },
            }),
          ),
        ),
        api: orNull(
          list(closed({ endpoint: ALIAS_SCHEMA, mitigation: { enum: ["log", "block"] } })),
        ),
      }),
    ),
    accounts: list(
      closed({
        alias: ALIAS_SCHEMA,
        buckets: orNull(
          list(
            closed({
              ...{ alias: ALIAS_SCHEMA, managedDomain: flag },
              ...{ domains: list(ALIAS_SCHEMA, 50), minTls: tls },
            }),
          ),
        ),
        workers: orNull(
          list(
            closed({
              ...{ alias: ALIAS_SCHEMA, devUrl: flag, secrets: list(code, 200) },
              bindings: list(closed({ name: code, kind: code, target: orNull(ALIAS_SCHEMA) }), 200),
            }),
          ),
        ),
        dependencies: orNull(yes),
      }),
    ),
    severities: list(
      closed({ ruleId: code, severity: { enum: [...SEVERITIES] }, owner: person, reason }),
    ),
    exceptions: list(
      closed({
        ...{ ruleId: code, resource: RESOURCE_REF_SCHEMA, condition: code, owner: person, reason },
        actual: { type: "object", additionalProperties: true },
        ...{ evidenceRef: code, approvedAt: time, expiresAt: time },
      }),
    ),
  }),
);

/** No deviation stays accepted for longer without another look. */
export const MAX_EXCEPTION_MS = 180 * 24 * 60 * 60 * 1000;

const isText = (value: unknown) => typeof value === "string" && value.length <= 120;
const isValue = (value: unknown) =>
  value === null ||
  typeof value === "boolean" ||
  isText(value) ||
  (Array.isArray(value) && value.length <= 200 && value.every(isText));

const refuse = (rule: string) => new ConnectorError("invalid_request", rule);

export function parseProfile(value: unknown): SecurityProfile {
  const profile = check(value);
  const once = (names: readonly string[], at: string) => {
    if (new Set(names).size !== names.length) throw refuse(`${at}: named twice`);
  };
  const { zones, accounts, severities, exceptions } = profile;
  once(
    [...zones, ...accounts].map((scope) => scope.alias),
    "/zones",
  );
  once(
    severities.map((s) => s.ruleId),
    "/severities",
  );
  for (const zone of zones) {
    once(
      (zone.dns ?? []).map((r) => r.alias),
      "/zones/dns",
    );
    once(
      (zone.access ?? []).map((r) => r.app),
      "/zones/access",
    );
    once(
      (zone.api ?? []).map((r) => r.endpoint),
      "/zones/api",
    );
  }
  for (const account of accounts) {
    once(
      (account.buckets ?? []).map((r) => r.alias),
      "/accounts/buckets",
    );
    once(
      (account.workers ?? []).map((r) => r.alias),
      "/accounts/workers",
    );
    for (const worker of account.workers ?? []) {
      once(
        [...worker.secrets, ...worker.bindings.map((b) => b.name)],
        "/accounts/workers/bindings",
      );
    }
  }
  if (!isTimestamp(profile.approvedAt)) throw refuse("/approvedAt: not an instant");
  for (const { actual, approvedAt, expiresAt } of exceptions) {
    const values = Object.values(actual);
    if (values.length === 0 || values.length > 10 || !values.every(isValue)) {
      throw refuse("/exceptions/actual: not the values of a finding");
    }
    if (!isTimestamp(approvedAt) || !isTimestamp(expiresAt)) {
      throw refuse("/exceptions: not an instant");
    }
    const life = Date.parse(expiresAt) - Date.parse(approvedAt);
    if (life <= 0 || life > MAX_EXCEPTION_MS) throw refuse("/exceptions: bad lifetime");
  }
  return profile;
}
