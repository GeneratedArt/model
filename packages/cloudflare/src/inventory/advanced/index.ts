import type { Outcome } from "../../index.ts";
import {
  accountRef,
  ALIAS,
  defineTool,
  flag,
  instant,
  integer,
  LIST_PROPERTIES,
  type ListInput,
  lister,
  listOf,
  listRows,
  oneOf,
  optional,
  manifestReads,
  proposedRead,
  rows,
  shape,
  text,
} from "../graph/index.ts";

export const ADVANCED_OPERATIONS = [
  ...manifestReads(
    "vectorize.indexes.list",
    "ai_gateway.gateways.list",
    "workflows.list",
    "containers.applications.list",
  ),
  proposedRead(
    "ai.models.search",
    "/accounts/{account_id}/ai/models/search",
    null,
    "Workers AI Metadata Read",
    "page",
  ),
];

export const listVectorizeIndexes = lister({
  name: "list_vectorize_indexes",
  description: "Lists the granted Vectorize indexes. Reads no vectors.",
  operationId: "vectorize.indexes.list",
  kind: "vectorize_index",
  idPath: "name",
  fields: {
    dimensions: { ...integer(1, 1_000_000), path: "config.dimensions" },
    metric: { ...oneOf("cosine", "euclidean", "dot-product"), path: "config.metric" },
    createdAt: optional({ ...instant, path: "created_on" }),
  },
}).tool;

export const listAiGateways = lister({
  name: "list_ai_gateways",
  description: "Lists the granted AI Gateways, without upstream credentials or export targets.",
  operationId: "ai_gateway.gateways.list",
  kind: "ai_gateway",
  idPath: "id",
  fields: {
    createdAt: optional({ ...instant, path: "created_at" }),
    requiresAuthentication: optional({ ...flag, path: "authentication" }),
    storesRequests: optional({ ...flag, path: "collect_logs" }),
    cacheSeconds: optional({ ...integer(), path: "cache_ttl" }),
    rateLimit: optional({ ...integer(), path: "rate_limiting_limit" }),
    rateLimitSeconds: optional({ ...integer(), path: "rate_limiting_interval" }),
  },
}).tool;

export const listWorkflows = lister({
  name: "list_workflows",
  description: "Lists the granted Workflows. Reads no instances and starts none.",
  operationId: "workflows.list",
  kind: "workflow",
  idPath: "name",
  fields: {
    className: optional({ ...text(/^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/), path: "class_name" }),
    createdAt: optional({ ...instant, path: "created_on" }),
    workerDeleted: optional({ ...flag, path: "script_deleted" }),
  },
  links: { worker: { kind: "worker", path: "script_name" } },
}).tool;

export const listContainers = lister({
  name: "list_containers",
  description: "Lists the granted container applications, without variables, keys or images.",
  operationId: "containers.applications.list",
  kind: "container",
  idPath: "id",
  fields: {
    createdAt: optional({ ...instant, path: "created_at" }),
    instances: optional(integer()),
    maxInstances: optional({ ...integer(), path: "max_instances" }),
    version: optional(integer()),
  },
}).tool;

const model = shape({
  name: text(/^@[a-z0-9-]{1,32}\/[a-z0-9-]{1,64}\/[A-Za-z0-9._-]{1,96}$/, 200),
  task: optional({ ...text(/^[A-Za-z0-9][A-Za-z0-9 -]{0,63}$/, 64), path: "task.name" }),
});
export type AiModel = ReturnType<typeof model.read>;

/** The catalogue is the same for every customer, so its entries need no alias. */
export const listWorkersAiModels = defineTool<
  Pick<ListInput, "limit" | "cursor"> & { accountAlias: string },
  AiModel[]
>({
  name: "list_workers_ai_models",
  description: "Lists the Workers AI model catalogue. Runs no model.",
  operations: ["ai.models.search"],
  properties: {
    accountAlias: ALIAS,
    limit: LIST_PROPERTIES.limit,
    cursor: LIST_PROPERTIES.cursor,
  },
  required: ["accountAlias"],
  output: listOf(model),
  run: (session, { accountAlias, ...asked }) =>
    listRows(
      session,
      {
        operationId: "ai.models.search",
        target: accountRef(session.context, accountAlias),
        noun: "model",
        rows,
        read: model.read,
      },
      asked,
    ),
});

export const ADVANCED_TOOLS = [
  listVectorizeIndexes,
  listWorkersAiModels,
  listAiGateways,
  listWorkflows,
  listContainers,
] as const;

export type Capability = "verified" | "unavailable" | "unknown";

/**
 * What a set of answers shows about each product. A failure says nothing about the product, so it
 * is `unknown`, and so is a tool that was not asked.
 */
export function capabilityMatrix(
  answers: Readonly<Record<string, Pick<Outcome<unknown>, "status"> | undefined>>,
): Record<string, Capability> {
  return Object.fromEntries(
    ADVANCED_TOOLS.map(({ name }) => {
      const status = answers[name]?.status;
      const verified = status === "ok" || status === "partial";
      const unavailable = status === "unavailable" || status === "denied";
      return [name, verified ? "verified" : unavailable ? "unavailable" : "unknown"];
    }),
  );
}
