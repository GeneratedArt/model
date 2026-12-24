import {
  ConnectorError,
  refKey,
  type Environment,
  type ResourceKind,
  type ResourceRef,
  type Schema,
} from "../../core/contracts/index.ts";
import type { ChangeKind, JsonObject, Observer } from "../planner/index.ts";
import { accountOf, conflict, DAY, row, rows, type Row } from "./shared.ts";

const PREFIX: Readonly<Record<Environment, string>> = {
  development: "ga-dev-",
  preview: "ga-preview-",
  production: "ga-",
};

/** The one name an alias has at the provider, so that asking twice cannot create two. */
export function storageName({ environment, alias }: ResourceRef): string {
  const name = `${PREFIX[environment]}${alias}`;
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(name)) {
    throw new ConnectorError("invalid_request", "the alias does not fit the provider's names");
  }
  return name;
}

interface Product {
  readonly kind: string;
  readonly targetKind: ResourceKind;
  readonly list: string;
  readonly create: string;
  readonly nameField: string;
  readonly idField: string;
  readonly spec: Readonly<Record<string, Schema>>;
  /** The settings of an existing resource, as far as a list shows them. */
  readonly seen: (item: Row) => JsonObject;
  readonly body: (name: string, spec: JsonObject) => JsonObject;
  /** The settings that must be visible afterwards. */
  readonly expected: (spec: JsonObject) => JsonObject;
  readonly notes: readonly string[];
}

const LOCATIONS = ["wnam", "enam", "weur", "eeur", "apac", "oc"];
const location: Schema = { enum: [...LOCATIONS, null] };
const hint = (field: string, { locationHint }: JsonObject): JsonObject =>
  typeof locationHint === "string" ? { [field]: locationHint } : {};

export const RETENTION: Schema = { type: "integer", minimum: 60, maximum: 14 * DAY };
/** What the provider uses for a queue that says nothing. */
const DEFAULT_RETENTION = 4 * DAY;

export function queueSettings(item: Row) {
  const settings = row(item["settings"] ?? {});
  const number = (key: string, otherwise: number) =>
    typeof settings[key] === "number" ? settings[key] : otherwise;
  return {
    deliveryDelay: number("delivery_delay", 0),
    paused: settings["delivery_paused"] === true,
    retentionSeconds: number("message_retention_period", DEFAULT_RETENTION),
  };
}

const PRODUCTS: readonly Product[] = [
  {
    ...{ kind: "d1.create", targetKind: "d1_database", nameField: "name", idField: "uuid" },
    ...{ list: "d1.databases.list", create: "d1.databases.create" },
    spec: { locationHint: location },
    seen: () => ({}),
    body: (name, spec) => ({ name, ...hint("primary_location_hint", spec) }),
    expected: () => ({}),
    notes: ["the provider does not show where the database is"],
  },
  {
    ...{ kind: "r2.create", targetKind: "r2_bucket", nameField: "name", idField: "name" },
    ...{ list: "r2.buckets.list", create: "r2.buckets.create" },
    spec: { locationHint: location, storageClass: { enum: ["Standard", "InfrequentAccess"] } },
    seen: (item) => ({
      storageClass: item["storage_class"] === "InfrequentAccess" ? "InfrequentAccess" : "Standard",
    }),
    body: (name, spec) => ({
      ...{ name, storageClass: spec["storageClass"] ?? "Standard" },
      ...hint("locationHint", spec),
    }),
    expected: ({ storageClass = "Standard" }) => ({ storageClass }),
    notes: ["the location is a wish that the provider need not follow"],
  },
  {
    ...{ kind: "kv.create", targetKind: "kv_namespace", nameField: "title", idField: "id" },
    ...{ list: "kv.namespaces.list", create: "kv.namespaces.create" },
    ...{ spec: {}, seen: () => ({}), expected: () => ({}), notes: [] },
    body: (title) => ({ title }),
  },
  {
    ...{ kind: "queue.create", targetKind: "queue", nameField: "queue_name", idField: "queue_id" },
    ...{ list: "queues.list", create: "queues.create" },
    spec: { retentionSeconds: RETENTION },
    seen: (item) => ({ retentionSeconds: queueSettings(item).retentionSeconds }),
    body: (name, { retentionSeconds = DEFAULT_RETENTION }) => ({
      ...{ queue_name: name, settings: { message_retention_period: retentionSeconds } },
    }),
    expected: ({ retentionSeconds = DEFAULT_RETENTION }) => ({ retentionSeconds }),
    notes: ["nothing reads the queue until it has a consumer"],
  },
];

/**
 * One change kind for each product. `registered` lists the only resources that can be created.
 * Production is never among them.
 */
export function createKinds(registered: readonly ResourceRef[]): readonly ChangeKind[] {
  const allowed = new Set(registered.map(refKey));
  return PRODUCTS.map((product): ChangeKind => {
    const { nameField, idField } = product;
    const byName: Observer = async (reader, target) => {
      const name = storageName(target);
      const found = rows(await reader.read(product.list, accountOf(target))).filter(
        (item) => String(item[nameField]).toLowerCase() === name,
      );
      const [item] = found;
      if (item === undefined) return { state: null };
      // Two with the same name, or one that differs in case only. Neither is safe to adopt.
      if (found.length > 1 || item[nameField] !== name) throw conflict("the name is ambiguous");
      return { state: { name, ...product.seen(item) } };
    };
    return {
      ...{ kind: product.kind, targetKind: product.targetKind, baseline: "by_name" },
      observers: { by_name: byName },
      spec: {
        ...{ type: "object", additionalProperties: false, properties: product.spec },
        required: Object.keys(product.spec),
      },
      async plan({ target, spec, before, reader }) {
        if (target.environment === "production" || !allowed.has(refKey(target))) {
          throw new ConnectorError("policy_denied", "this resource is not registered for creation");
        }
        const name = storageName(target);
        const expected = { name, ...product.expected(spec) };
        if (before !== null) {
          const isSame = Object.entries(expected).every(([key, value]) => before[key] === value);
          if (!isSame) throw conflict("a resource with this name exists with other settings");
          return { steps: [], impact: noImpact([]), recoveryLimits: [] };
        }
        const all = rows(await reader.read(product.list, accountOf(target)));
        const isTaken = all.some(
          (item) =>
            reader.aliasOf(target.kind, target.scopeAlias, String(item[idField])) === target.alias,
        );
        if (isTaken) throw conflict("the alias belongs to a resource with another name");
        return {
          steps: [
            {
              ...{ id: "create", operationId: product.create, target, params: {}, files: [] },
              ...{ body: product.body(name, spec), observer: "by_name", expected },
              ...{ summary: `create ${name}`, recoverability: "forward_only", recovery: null },
            },
          ],
          impact: noImpact([
            `${all.length} exist in this account; its limit and the price are not known`,
            "the alias can be used after the grant names the new resource",
            ...product.notes,
          ]),
          recoveryLimits: ["the new resource stays; removing it is a destructive change"],
        };
      },
    };
  });
}

export const noImpact = (notes: readonly string[], affects: readonly ResourceRef[] = []) => ({
  ...{ affects, notes, quota: null, cost: null },
});
