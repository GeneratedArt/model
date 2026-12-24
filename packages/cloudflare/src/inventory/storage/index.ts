import { ConnectorError, type ResourceRef } from "../../index.ts";
import {
  accountRef,
  ALIAS,
  defineTool,
  dig,
  findGranted,
  findOne,
  flag,
  instant,
  integer,
  LIST_PROPERTIES,
  lister,
  listOf,
  listRows,
  oneOf,
  optional,
  manifestReads,
  reference,
  refOf,
  requireSame,
  rows,
  shape,
  text,
  word,
} from "../graph/index.ts";
import { isGrantedPrefix, PREFIX_SCHEMA } from "./prefix.ts";

export * from "./prefix.ts";

export const STORAGE_OPERATIONS = [
  ...manifestReads(
    "d1.databases.list",
    "d1.databases.get",
    "d1.schema.inspect",
    "r2.buckets.list",
    "r2.buckets.get",
    "r2.objects.list",
    "kv.namespaces.list",
    "queues.get",
    "queues.consumers.list",
    "durable_objects.namespaces.list",
  ),
];

const jurisdiction = optional(oneOf("default", "eu", "us", "fedramp", "fedramp-high"));

export const listD1Databases = lister({
  name: "list_d1_databases",
  description: "Lists the granted D1 databases of one account.",
  operationId: "d1.databases.list",
  kind: "d1_database",
  idPath: "uuid",
  fields: {
    createdAt: optional({ ...instant, path: "created_at" }),
    version: optional(word),
    jurisdiction,
  },
}).tool;

const databaseFields = {
  createdAt: optional({ ...instant, path: "created_at" }),
  version: optional(word),
  jurisdiction,
  tables: optional({ ...integer(), path: "num_tables" }),
  bytes: optional({ ...integer(), path: "file_size" }),
  replication: optional({ ...oneOf("auto", "disabled"), path: "read_replication.mode" }),
};
const database = shape({ ref: reference, ...databaseFields });
export type D1Database = ReturnType<typeof database.read>;
export const inspectD1Database = defineTool<{ databaseAlias: string }, D1Database>({
  name: "inspect_d1_database",
  description: "Describes one D1 database: size, table count and replication. No contents.",
  operations: ["d1.databases.get"],
  properties: { databaseAlias: ALIAS },
  required: ["databaseAlias"],
  output: database,
  run: async (session, { databaseAlias }) => {
    const ref = findGranted(session, "d1_database", databaseAlias);
    const { data } = await session.read("d1.databases.get", ref);
    requireSame(session, ref, dig(data, "uuid"));
    return { data: { ref, ...shape(databaseFields).read(data) }, items: 1 };
  },
});

/** The fixed query of the manifest stops here. */
export const MAX_SCHEMA_ROWS = 2000;
const sqlName = text(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/, 64);
const column = shape({
  name: sqlName,
  type: optional(text(/^[A-Z]{1,20}$/, 20)),
  primaryKey: flag,
});
const table = shape({ name: sqlName, columns: listOf(column), indexes: listOf(sqlName) });
export type D1Table = ReturnType<typeof table.read>;

export const inspectD1Schema = defineTool<
  { databaseAlias: string },
  { ref: ResourceRef; tables: D1Table[] }
>({
  name: "inspect_d1_schema",
  description: "Lists tables, columns and indexes with one fixed query. Reads no rows of a table.",
  operations: ["d1.schema.inspect"],
  properties: { databaseAlias: ALIAS },
  required: ["databaseAlias"],
  output: shape({ ref: reference, tables: listOf(table) }),
  run: async (session, { databaseAlias }) => {
    const ref = findGranted(session, "d1_database", databaseAlias);
    const [first, ...others] = rows((await session.read("d1.schema.inspect", ref)).data);
    if (others.length > 0 || dig(first, "success") !== true) {
      throw new ConnectorError("malformed_response", "query result");
    }
    const listed = rows(first, "results");
    const tables = new Map<string, D1Table>();
    const indexes = new Map<string, string[]>();
    for (const item of listed) {
      // Whoever creates a table picks its name, so an unusual one is not repeated.
      await session.part("table, column or index", () => {
        const name = sqlName.read(dig(item, "object"));
        if (dig(item, "kind") === "index") {
          const owner = sqlName.read(dig(item, "parent"));
          const known = indexes.get(owner) ?? [];
          if (!known.includes(name)) indexes.set(owner, [...known, name]);
          return Promise.resolve();
        }
        const found = tables.get(name) ?? { name, columns: [], indexes: [] };
        tables.set(name, found);
        if (dig(item, "column_name") === null) return Promise.resolve();
        const type = dig(item, "column_type");
        found.columns.push({
          name: sqlName.read(dig(item, "column_name")),
          type:
            typeof type === "string" && /^[A-Za-z]{1,20}$/.test(type) ? type.toUpperCase() : null,
          primaryKey: integer().read(dig(item, "primary_key")) > 0,
        });
        return Promise.resolve();
      });
    }
    if (listed.length >= MAX_SCHEMA_ROWS) session.miss("rest of the schema", "row limit");
    const data = [...tables.values()].map((t) => ({ ...t, indexes: indexes.get(t.name) ?? [] }));
    return { data: { ref, tables: data }, items: data.length };
  },
});

const buckets = lister({
  name: "list_r2_buckets",
  description: "Lists the granted R2 buckets of one account.",
  operationId: "r2.buckets.list",
  kind: "r2_bucket",
  idPath: "name",
  fields: {
    createdAt: optional({ ...instant, path: "creation_date" }),
    location: optional(oneOf("apac", "eeur", "enam", "weur", "wnam", "oc")),
    storageClass: optional({ ...oneOf("Standard", "InfrequentAccess"), path: "storage_class" }),
    jurisdiction,
  },
});
export const listR2Buckets = buckets.tool;

const objects = shape({ count: integer(), bytes: integer(), newest: optional(instant) });

export const inspectR2Bucket = defineTool<
  { bucketAlias: string; prefix?: string; limit?: number; cursor?: string },
  {
    bucket: ReturnType<typeof buckets.summary.read>;
    objects: ReturnType<typeof objects.read> | null;
  }
>({
  name: "inspect_r2_bucket",
  description:
    "Describes one R2 bucket. With a granted prefix it also counts one page of objects. Object names and contents are never returned.",
  operations: ["r2.buckets.get", "r2.objects.list"],
  properties: {
    bucketAlias: ALIAS,
    prefix: PREFIX_SCHEMA,
    limit: LIST_PROPERTIES.limit,
    cursor: LIST_PROPERTIES.cursor,
  },
  required: ["bucketAlias"],
  output: shape({ bucket: buckets.summary, objects: optional(objects) }),
  run: async (session, { bucketAlias, prefix, ...asked }) => {
    const ref = findGranted(session, "r2_bucket", bucketAlias);
    if (prefix === undefined && (asked.cursor !== undefined || asked.limit !== undefined)) {
      throw new ConnectorError("invalid_request", "/prefix: needed to page through objects");
    }
    if (prefix !== undefined && !isGrantedPrefix(session.require(ref), prefix)) {
      throw new ConnectorError("policy_denied", "target is not granted");
    }
    const { data } = await session.read("r2.buckets.get", ref);
    requireSame(session, ref, dig(data, "name"));
    const bucket = buckets.spec(session, ref.scopeAlias).read(data, ref);
    if (prefix === undefined) return { data: { bucket, objects: null }, items: 1 };
    let next: string | null = null;
    const counted = await session.part("objects", async () => {
      const page = await listRows(
        session,
        {
          operationId: "r2.objects.list",
          target: ref,
          params: { prefix },
          noun: "object",
          rows,
          read: (item) => {
            const key = dig(item, "key");
            if (typeof key !== "string" || !key.startsWith(prefix)) {
              throw new ConnectorError("malformed_response", "object outside the prefix");
            }
            return {
              bytes: integer().read(dig(item, "size")),
              at: instant.read(dig(item, "lastModified")),
            };
          },
        },
        asked,
      );
      next = page.next ?? null;
      return {
        count: page.data.length,
        bytes: page.data.reduce((sum, o) => sum + o.bytes, 0),
        newest:
          page.data
            .map((o) => o.at)
            .toSorted()
            .at(-1) ?? null,
      };
    });
    return { data: { bucket, objects: counted }, items: 1, next };
  },
});

export const listKvNamespaces = lister({
  name: "list_kv_namespaces",
  description: "Lists the granted KV namespaces of one account. No keys and no values.",
  operationId: "kv.namespaces.list",
  kind: "kv_namespace",
  idPath: "id",
  fields: { jurisdiction },
}).tool;

/** An empty list that was cut off does not say that there are none. */
function requireSome(listed: unknown[], complete: boolean): void {
  if (listed.length === 0 && !complete) {
    throw new ConnectorError("provider_unavailable", "the list could not be read to its end");
  }
}

const consumer = shape({
  type: oneOf("worker", "http_pull"),
  /** Null with type `worker` when the Worker is not granted. */
  worker: optional(reference),
  deadLetterQueue: optional(reference),
  deadLetter: oneOf("none", "granted", "not_granted"),
  batchSize: optional(integer()),
  /** How long a batch may fill, in milliseconds. */
  maxWaitMs: optional(integer()),
  maxRetries: optional(integer()),
});
const producer = shape({ type: oneOf("worker", "r2_bucket"), ref: optional(reference) });
const queueFields = {
  createdAt: optional({ ...instant, path: "created_on" }),
  deliveryPaused: optional({ ...flag, path: "settings.delivery_paused" }),
  retentionSeconds: optional({ ...integer(), path: "settings.message_retention_period" }),
};
const queue = shape({
  ref: reference,
  ...queueFields,
  /** Null when the provider did not list them. */
  producers: optional(listOf(producer)),
  /** Null when the consumers could not be read, which is not the same as none. */
  consumers: optional(listOf(consumer)),
  consumerState: oneOf("present", "none"),
});
export type QueueDetails = ReturnType<typeof queue.read>;

export const inspectQueue = defineTool<{ queueAlias: string }, QueueDetails>({
  name: "inspect_queue",
  description: "Shows who sends to a queue, who reads it and where failed messages go.",
  operations: ["queues.get", "queues.consumers.list"],
  properties: { queueAlias: ALIAS },
  required: ["queueAlias"],
  output: queue,
  run: async (session, { queueAlias }) => {
    const ref = findGranted(session, "queue", queueAlias);
    const { host, context } = session;
    const scope = ref.scopeAlias;
    const { data, complete } = await session.read("queues.get", ref);
    requireSame(session, ref, dig(data, "queue_id"));
    const senders = await session.part("producers", () => {
      const listed = rows(data, "producers");
      requireSome(listed, complete);
      return Promise.resolve(
        listed.map((item) => {
          const type = oneOf("worker", "r2_bucket").read(dig(item, "type"));
          const target =
            type === "worker"
              ? refOf(session, "worker", scope, dig(item, "script"))
              : type === "r2_bucket"
                ? refOf(session, "r2_bucket", scope, dig(item, "bucket_name"))
                : null;
          return { type, ref: target };
        }),
      );
    });
    const total = dig(data, "producers_total_count");
    if (senders !== null && typeof total === "number" && total !== senders.length) {
      session.miss("producers", "the provider listed only some");
    }
    const consumers = await session.part("consumers", async () => {
      const reply = await session.read("queues.consumers.list", ref);
      const listed = rows(reply.data);
      requireSome(listed, reply.complete);
      const expected = dig(data, "consumers_total_count");
      if (typeof expected === "number" && expected !== listed.length) {
        throw new ConnectorError("conflict", "the provider contradicts itself about consumers");
      }
      return listed.map((item) => {
        const type = oneOf("worker", "http_pull").read(dig(item, "type"));
        const script = dig(item, "script_name");
        if (type === "worker" && (typeof script !== "string" || script === "")) {
          throw new ConnectorError("malformed_response", "a consumer has no name");
        }
        const dead = dig(item, "dead_letter_queue");
        const named = typeof dead === "string" && dead !== "";
        const letters = named ? host.directory.aliasOfName(context, "queue", scope, dead) : null;
        return {
          type,
          worker: refOf(session, "worker", scope, script),
          deadLetterQueue: letters,
          deadLetter: !named ? "none" : letters === null ? "not_granted" : "granted",
          batchSize: optional(integer()).read(dig(item, "settings.batch_size")),
          maxWaitMs: optional(integer()).read(dig(item, "settings.max_wait_time_ms")),
          maxRetries: optional(integer()).read(dig(item, "settings.max_retries")),
        } as const;
      });
    });
    return {
      data: {
        ref,
        ...shape(queueFields).read(data),
        producers: senders,
        consumers,
        consumerState: consumers === null ? "unknown" : consumers.length > 0 ? "present" : "none",
      },
      items: 1,
    };
  },
});

const namespaceFields = {
  className: optional({ ...text(/^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/), path: "class" }),
  sqlite: optional({ ...flag, path: "use_sqlite" }),
};
const namespace = shape({ ref: reference, ...namespaceFields, worker: optional(reference) });
export type DurableObjectNamespace = ReturnType<typeof namespace.read>;

export const inspectDurableObject = defineTool<{ namespaceAlias: string }, DurableObjectNamespace>({
  name: "inspect_durable_object",
  description: "Describes one Durable Object namespace. Lists no objects and reads no state.",
  operations: ["durable_objects.namespaces.list"],
  properties: { namespaceAlias: ALIAS },
  required: ["namespaceAlias"],
  output: namespace,
  run: async (session, { namespaceAlias }) => {
    const only = findGranted(session, "durable_object_namespace", namespaceAlias);
    const data = await findOne<DurableObjectNamespace>(
      session,
      {
        operationId: "durable_objects.namespaces.list",
        target: accountRef(session.context, only.scopeAlias),
        kind: only.kind,
        scopeAlias: only.scopeAlias,
        rows,
        idPath: "id",
        read: (item, ref) => ({
          ref,
          ...shape(namespaceFields).read(item),
          worker: refOf(session, "worker", ref.scopeAlias, dig(item, "script")),
        }),
      },
      only,
    );
    return { data, items: 1 };
  },
});

export const STORAGE_TOOLS = [
  listD1Databases,
  inspectD1Database,
  inspectD1Schema,
  listR2Buckets,
  inspectR2Bucket,
  listKvNamespaces,
  inspectQueue,
  inspectDurableObject,
] as const;
