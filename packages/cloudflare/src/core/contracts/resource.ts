import { compileSchema, type Schema } from "./schema.ts";
import { ConnectorError } from "./errors.ts";

export const ENVIRONMENTS = ["development", "preview", "production"] as const;
export type Environment = (typeof ENVIRONMENTS)[number];

/** Kinds of things a tool can name. A new kind is a change to this file. */
export const RESOURCE_KINDS = [
  "account",
  "zone",
  "worker",
  "worker_version",
  "worker_deployment",
  "worker_domain",
  "worker_route",
  "worker_secret",
  "worker_build",
  "pages_project",
  "d1_database",
  "d1_migration",
  "r2_bucket",
  "kv_namespace",
  "queue",
  "queue_consumer",
  "durable_object_namespace",
  "workflow",
  "vectorize_index",
  "ai_gateway",
  "container",
  "dns_record",
  "zone_setting",
  "ruleset",
  "access_app",
  "access_policy",
  "api_shield",
  "gateway_rule",
  "health_check",
  "api_token",
] as const;
export type ResourceKind = (typeof RESOURCE_KINDS)[number];

/**
 * Names a resource by aliases that only this project's grant can resolve. Provider IDs never
 * appear in one.
 */
export interface ResourceRef {
  readonly kind: ResourceKind;
  readonly alias: string;
  /** The account or zone the resource belongs to. */
  readonly scopeAlias: string;
  readonly environment: Environment;
}

export const ALIAS_PATTERN = "^[a-z][a-z0-9_-]{0,62}$";
export const ALIAS_SCHEMA = { type: "string", pattern: ALIAS_PATTERN } as const satisfies Schema;

export const RESOURCE_REF_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["kind", "alias", "scopeAlias", "environment"],
  properties: {
    kind: { enum: [...RESOURCE_KINDS] },
    alias: ALIAS_SCHEMA,
    scopeAlias: ALIAS_SCHEMA,
    environment: { enum: [...ENVIRONMENTS] },
  },
} as const satisfies Schema;

/** Provider IDs are 32 hexadecimal digits or UUIDs. One used as an alias would leak. */
const PROVIDER_ID = /^[0-9a-f]{32}$|^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function isAlias(value: unknown): value is string {
  return (
    typeof value === "string" && new RegExp(ALIAS_PATTERN).test(value) && !PROVIDER_ID.test(value)
  );
}

const checkRef = compileSchema<ResourceRef>(RESOURCE_REF_SCHEMA);

export function parseResourceRef(value: unknown): ResourceRef {
  const ref = checkRef(value);
  if (!isAlias(ref.alias) || !isAlias(ref.scopeAlias)) {
    throw new ConnectorError("invalid_request", "an alias looks like a provider ID");
  }
  return ref;
}

/** One key for a reference, for maps and comparisons. Aliases cannot contain the separator. */
export const refKey = ({ kind, alias, scopeAlias, environment }: ResourceRef): string =>
  `${environment}/${scopeAlias}/${kind}/${alias}`;
