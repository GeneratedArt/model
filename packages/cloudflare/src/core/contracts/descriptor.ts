import { ConnectorError } from "./errors.ts";
import { RESOURCE_KINDS, type Environment, type ResourceKind } from "./resource.ts";
import { compileSchema, type Schema } from "./schema.ts";

/** What an operation can do, in rising order. It follows the purpose and not the HTTP verb. */
export const RISKS = ["READ", "PLAN", "DEV_WRITE", "HIGH", "DESTRUCTIVE"] as const;
export type Risk = (typeof RISKS)[number];

/** Who must approve one execution. `owner` is always somebody other than the requester. */
export const APPROVAL_CLASSES = ["none", "operator", "owner"] as const;
export type ApprovalClass = (typeof APPROVAL_CLASSES)[number];

export const approvalFor = (risk: Risk): ApprovalClass =>
  risk === "READ" || risk === "PLAN" ? "none" : risk === "DEV_WRITE" ? "operator" : "owner";

/** The risk in an environment. Nothing in production is ordinary development work. */
export const effectiveRisk = (risk: Risk, environment: Environment): Risk =>
  risk === "DEV_WRITE" && environment === "production" ? "HIGH" : risk;

export const isMutation = (risk: Risk): boolean => approvalFor(risk) !== "none";

export const TRANSPORTS = ["rest", "graphql", "s3", "local"] as const;
export const DATA_CLASSES = ["metadata", "configuration", "content", "secret"] as const;
/** `single` has one result. `page`, `cursor` and `token` are how the provider continues. */
export const PAGINATION_MODES = ["single", "unpaged", "page", "cursor", "token"] as const;

export interface Pagination {
  readonly mode: (typeof PAGINATION_MODES)[number];
  /** The provider's largest page. Null when it has none or does not say. */
  readonly maxPageSize: number | null;
}

/**
 * One thing the connector can do, at the provider or locally. Descriptors are data in the
 * manifest (#73). Nothing outside it can be called.
 */
export interface OperationDescriptor {
  /** For example `workers.versions.list`. */
  readonly id: string;
  readonly version: number;
  readonly transport: (typeof TRANSPORTS)[number];
  /** Null for a local operation. */
  readonly method: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | null;
  /** Template below the API root, or the name of a fixed GraphQL query. Null when local. */
  readonly path: string | null;
  /** What a grant must cover before the operation is considered. */
  readonly scope: "account" | "zone" | "none";
  /** The kind of the target. Null when the operation is about the whole scope. */
  readonly targetKind: ResourceKind | null;
  readonly risk: Risk;
  readonly dataClass: (typeof DATA_CLASSES)[number];
  readonly pagination: Pagination;
  /** Any one of these permission groups may do, as the provider's schema says. */
  readonly permissionCandidates: readonly string[];
  /** Plan or product the provider requires. Null when none is known. */
  readonly entitlement: string | null;
  /** Commit of the provider schema or documentation it was reviewed against. Null when local. */
  readonly sourceRevision: string | null;
  /** Why it cannot run. Null when enabled. */
  readonly disabledReason: string | null;
}

const text = { type: "string", minLength: 1, maxLength: 200 } as const;
const orNull = (schema: Schema): Schema => ({ anyOf: [schema, { type: "null" }] });

export const DESCRIPTOR_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: [
    ...["id", "version", "transport", "method", "path", "scope", "targetKind", "risk"],
    ...["dataClass", "pagination", "permissionCandidates", "entitlement", "sourceRevision"],
    "disabledReason",
  ],
  properties: {
    id: { type: "string", pattern: "^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*){1,4}$", maxLength: 80 },
    version: { type: "integer", minimum: 1 },
    transport: { enum: [...TRANSPORTS] },
    method: { enum: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", null] },
    path: orNull(text),
    scope: { enum: ["account", "zone", "none"] },
    targetKind: { enum: [...RESOURCE_KINDS, null] },
    risk: { enum: [...RISKS] },
    dataClass: { enum: [...DATA_CLASSES] },
    pagination: {
      type: "object",
      additionalProperties: false,
      required: ["mode", "maxPageSize"],
      properties: {
        mode: { enum: [...PAGINATION_MODES] },
        maxPageSize: orNull({ type: "integer", minimum: 1 }),
      },
    },
    permissionCandidates: { type: "array", items: text, uniqueItems: true, maxItems: 100 },
    entitlement: orNull(text),
    sourceRevision: orNull({ type: "string", pattern: "^[0-9a-f]{40}$" }),
    disabledReason: orNull(text),
  },
} satisfies Schema;

const check = compileSchema<OperationDescriptor>(DESCRIPTOR_SCHEMA);

const fail = (reason: string): never => {
  throw new ConnectorError("invalid_request", reason);
};

/** Checks the shape and that the fields agree with each other. */
export function parseDescriptor(value: unknown): OperationDescriptor {
  const d = check(value);
  const isLocal = d.transport === "local";
  if (isLocal !== (d.method === null)) fail("/method: only a local operation has none");
  if (isLocal !== (d.path === null)) fail("/path: only a local operation has none");
  if (isLocal !== (d.sourceRevision === null)) {
    fail("/sourceRevision: only a local operation has none");
  }
  if (isLocal && isMutation(d.risk)) fail("/risk: a local operation changes nothing");
  // The reverse does not hold: some reads are POST requests.
  if (d.method !== null && ["PUT", "PATCH", "DELETE"].includes(d.method) && !isMutation(d.risk)) {
    fail("/risk: this method changes something");
  }
  if (d.method === "DELETE" && d.risk !== "DESTRUCTIVE") fail("/risk: a deletion is destructive");
  if (d.dataClass === "secret" && d.risk !== "HIGH" && d.risk !== "DESTRUCTIVE") {
    fail("/risk: secrets are never ordinary work");
  }
  if (!isLocal && d.permissionCandidates.length === 0 && d.disabledReason === null) {
    fail("/disabledReason: an operation without known permissions stays disabled");
  }
  return d;
}
