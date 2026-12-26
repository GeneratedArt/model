import { ConnectorError, type ResourceKind, type ResourceRef } from "../../core/contracts/index.ts";
import {
  accountOf,
  closed,
  FOREIGN,
  impact,
  requireState,
  row,
  rows,
  stateDigest,
  type ChangeKind,
  type JsonObject,
  type Observer,
  type Reader,
  type Row,
  type State,
} from "../planner/index.ts";
import {
  DEFAULT_RULES,
  EVIDENCE_REF,
  ineligible,
  missingEvidence,
  type EvidenceRules,
  type EvidenceStore,
} from "./evidence.ts";

/** Whether a text stands anywhere in a value, whatever the binding type is called. */
function mentions(value: unknown, names: readonly string[]): boolean {
  if (typeof value === "string") return names.includes(value);
  if (typeof value !== "object" || value === null) return false;
  return Object.values(value).some((one) => mentions(one, names));
}

const text = (value: unknown) => (typeof value === "string" ? value : "");
/** A number the provider gave. Unknown is not zero. */
const count = (value: unknown): number => {
  if (typeof value === "number") return value;
  throw new ConnectorError("malformed_response", "a count is missing");
};

/** A text the provider must give. What it left out may be the very thing that matters. */
const given = (value: unknown): string => {
  if (typeof value === "string" && value !== "") return value;
  throw new ConnectorError("malformed_response", "a name or a time is missing");
};

/** Workers and Pages projects that name one of `names`, by alias. */
async function users(reader: Reader, target: ResourceRef, names: readonly string[]) {
  const account = accountOf(target);
  const found: string[] = [];
  for (const { id } of rows(await reader.read("workers.scripts.list", account))) {
    const alias = reader.aliasOf("worker", target.scopeAlias, given(id));
    if (alias === target.alias && target.kind === "worker") continue;
    // Its bindings cannot be read, so it may use the target.
    if (alias === null) found.push(`worker ${FOREIGN}`);
    else {
      const worker: ResourceRef = { ...target, kind: "worker", alias };
      const {
        bindings,
        tags: _,
        ...others
      } = row(await reader.read("workers.settings.get", worker));
      // Besides bindings, a Worker can send its logs to another one, or hand it a class.
      if (mentions([rows(bindings), others], names)) found.push(`worker ${alias}`);
    }
  }
  for (const project of rows(await reader.read("pages.projects.list", account))) {
    if (!mentions(project["deployment_configs"] ?? names, names)) continue;
    const alias = reader.aliasOf("pages_project", target.scopeAlias, text(project["name"]));
    found.push(`pages_project ${alias ?? FOREIGN}`);
  }
  return found;
}

/** Queues that take from or give to something with this name. */
async function queues(reader: Reader, target: ResourceRef, isLinked: (queue: Row) => boolean) {
  const all = rows(await reader.read("queues.list", accountOf(target)));
  return all.filter(isLinked).map(({ queue_id: id }) => {
    const alias = reader.aliasOf("queue", target.scopeAlias, given(id));
    return `queue ${alias ?? FOREIGN}`;
  });
}

/** Everything on one end of a queue. A list that is missing or cut is not an empty one. */
function parts(queue: Row, key: "consumers" | "producers"): Row[] {
  const total = queue[`${key}_total_count`];
  const found = queue[key] === undefined && total === 0 ? [] : rows(queue[key]);
  if (total !== undefined && total !== found.length) {
    throw new ConnectorError("malformed_response", `not all ${key} of a queue are listed`);
  }
  return found;
}

/** The name in `field`, which everything of this type must have. */
const nameIn = (part: Row, type: string, field: string): unknown =>
  part["type"] === type ? given(part[field]) : part[field];

/** Routes, custom domains, timers and queues that lead to a Worker. */
async function entrances(
  reader: Reader,
  target: ResourceRef,
  name: string,
  zones: readonly ResourceRef[],
): Promise<string[]> {
  const account = accountOf(target);
  const found: string[] = [];
  for (const { id } of rows(await reader.read("zones.list", account))) {
    const zone = zones.find(({ alias }) => reader.aliasOf("zone", alias, given(id)) === alias);
    // Its routes cannot be read, so one may lead here.
    if (zone === undefined) found.push(`zone ${FOREIGN}`);
    else {
      const routes = rows(await reader.read("workers.routes.list", zone));
      if (routes.some(({ script }) => script === name)) found.push(`worker_route ${zone.alias}`);
    }
  }
  const domains = rows(await reader.read("workers.domains.list", account));
  if (domains.some(({ service }) => given(service) === name)) found.push("worker_domain");
  const { schedules } = row(await reader.read("workers.schedules.get", target));
  if (rows(schedules).length > 0) found.push("schedule");
  const linked = await queues(
    reader,
    target,
    (queue) =>
      parts(queue, "consumers").some((one) => nameIn(one, "worker", "script_name") === name) ||
      parts(queue, "producers").some((one) => nameIn(one, "worker", "script") === name),
  );
  return [...found, ...linked];
}

interface Product {
  readonly targetKind: ResourceKind;
  readonly list: string;
  readonly remove: string;
  readonly nameField: string;
  readonly idField: string;
  /** What tells this state from a later one, as far as the provider shows it. */
  seen(reader: Reader, target: ResourceRef, item: Row): Promise<JsonObject>;
  /** What else uses it, besides Workers and Pages projects. */
  links(
    reader: Reader,
    target: ResourceRef,
    name: string,
    zones: readonly ResourceRef[],
  ): Promise<string[]>;
  /** What a backup must hold. */
  needs(state: JsonObject): readonly string[];
  /** What can be done afterwards, and what stays lost. */
  readonly limits: readonly string[];
}

const none = () => Promise.resolve([]);
const UNSEEN = "the provider does not show whether something was written after it was retired";

const PRODUCTS: readonly Product[] = [
  {
    ...{ targetKind: "worker", list: "workers.scripts.list", remove: "workers.scripts.delete" },
    ...{ nameField: "id", idField: "id" },
    async seen(reader, target, item) {
      const secrets = rows(await reader.read("workers.secrets.list", target));
      return {
        changedAt: given(item["modified_on"]),
        secrets: secrets.map(({ name }) => given(name)).toSorted(),
      };
    },
    links: entrances,
    needs: ({ secrets }) => [
      ...["code", "configuration"],
      ...(secrets as readonly string[]).map((name) => `secret:${name}`),
    ],
    limits: [
      "the Worker can be deployed again from the backup, as a new Worker without its history",
      "each secret must be set again by its owner",
      "Durable Objects of the Worker are not covered; the provider refuses while there are any",
      "requests to its workers.dev address are not seen here",
    ],
  },
  {
    ...{ targetKind: "d1_database", list: "d1.databases.list", remove: "d1.databases.delete" },
    ...{ nameField: "name", idField: "uuid", links: none, needs: () => ["data"] },
    async seen(reader, target) {
      const database = row(await reader.read("d1.databases.get", target));
      return {
        createdAt: given(database["created_at"]),
        // Its count of tables is no longer accurate, as the provider says itself.
        size: count(database["file_size"]),
      };
    },
    limits: [
      "the backup can be loaded into a new database, and each user must be bound to that",
      "the provider's own restore points end with the database",
      UNSEEN,
    ],
  },
  {
    ...{ targetKind: "kv_namespace", list: "kv.namespaces.list", remove: "kv.namespaces.delete" },
    ...{ nameField: "title", idField: "id", links: none, needs: () => ["data"] },
    seen: () => Promise.resolve({}),
    limits: ["the backup can be loaded into a new namespace, without the old expiry times", UNSEEN],
  },
  {
    ...{ targetKind: "r2_bucket", list: "r2.buckets.list", remove: "r2.buckets.delete" },
    ...{ nameField: "name", idField: "name", needs: () => ["data", "configuration"] },
    seen: (_reader, _target, item) => Promise.resolve({ createdAt: given(item["creation_date"]) }),
    async links(reader, target, name) {
      const access = row(await reader.read("r2.public_access.get", target));
      const linked = await queues(reader, target, (queue) =>
        parts(queue, "producers").some((one) => nameIn(one, "r2_bucket", "bucket_name") === name),
      );
      const domains = rows(await reader.read("r2.custom_domains.list", target));
      return [
        ...(access["enabled"] === false ? [] : ["public access"]),
        ...domains.filter(({ enabled }) => enabled !== false).map(() => "custom domain"),
        ...linked,
      ];
    },
    limits: [
      "the provider refuses while the bucket holds an object; nothing here empties one",
      "a new bucket can take the name, and holds nothing until the backup is loaded",
      UNSEEN,
    ],
  },
  {
    ...{ targetKind: "queue", list: "queues.list", remove: "queues.delete" },
    ...{ nameField: "queue_name", idField: "queue_id" },
    async seen(reader, target, item) {
      const metrics = row(await reader.read("queues.metrics.get", target));
      return { changedAt: given(item["modified_on"]), backlog: count(metrics["backlog_count"]) };
    },
    async links(reader, target, name) {
      const own = await queues(
        reader,
        target,
        (queue) =>
          queue["queue_name"] === name &&
          parts(queue, "consumers").length + parts(queue, "producers").length > 0,
      );
      const linked = await queues(
        reader,
        target,
        (queue) =>
          queue["queue_name"] !== name &&
          parts(queue, "consumers").some((one) => one["dead_letter_queue"] === name),
      );
      return [...(own.length > 0 ? ["consumer or producer"] : []), ...linked];
    },
    needs: ({ backlog }) => (backlog === 0 ? ["configuration"] : ["configuration", "data"]),
    limits: [
      "a new queue can take the name; messages are lost",
      "the count of messages is a guess",
    ],
  },
];

const KIND_NAMES: Partial<Record<ResourceKind, string>> = {
  ...{ d1_database: "d1", kv_namespace: "kv", r2_bucket: "r2" },
};

const inUse = (state: JsonObject) => (state["usedBy"] as readonly string[]).length;

export interface DeletionPorts {
  readonly store: EvidenceStore;
  readonly now: () => number;
  /** Every zone of the grant, because routes are listed for one zone at a time. */
  readonly zones: readonly ResourceRef[];
  readonly rules?: EvidenceRules;
}

export const confirmation = ({ kind, alias, environment }: ResourceRef): string =>
  `delete ${environment} ${kind} ${alias}`;

/**
 * One change kind for each product that can lose something, `worker.delete` for example. They
 * belong in a planner and an executor of their own, which only the owner's desk holds.
 */
export function deletionKinds(ports: DeletionPorts): readonly ChangeKind[] {
  const { store, now, zones, rules = DEFAULT_RULES } = ports;
  return PRODUCTS.map((product): ChangeKind => {
    const { targetKind, nameField, idField } = product;
    const whole: Observer = async (reader, target) => {
      const item = rows(await reader.read(product.list, accountOf(target))).find(
        (one) => reader.aliasOf(targetKind, target.scopeAlias, text(one[idField])) === target.alias,
      );
      if (item === undefined) return { state: null };
      const name = given(item[nameField]);
      const names = [...new Set([name, given(item[idField])])];
      const usedBy = [
        ...(await users(reader, target, names)),
        ...(await product.links(reader, target, name, zones)),
      ];
      const seen = await product.seen(reader, target, item);
      return { state: { name, ...seen, usedBy: usedBy.toSorted() } };
    };
    /** What is missing now. Records can be withdrawn after the plan was made. */
    const missing = async (target: ResourceRef, spec: JsonObject, before: State) => {
      const state = requireState(before);
      const refs = spec as unknown as { retirementRef: string; backupRef: string };
      return [
        ...(inUse(state) > 0 ? [`${inUse(state)} other things may still use it`] : []),
        ...(await missingEvidence(target, refs, product.needs(state), stateDigest(before), {
          ...{ store, rules, now: now() },
        })),
      ];
    };
    return {
      ...{ kind: `${KIND_NAMES[targetKind] ?? targetKind}.delete`, targetKind, baseline: "whole" },
      observers: { whole },
      spec: closed({
        confirm: { type: "string", maxLength: 200 },
        ...{ retirementRef: EVIDENCE_REF, backupRef: EVIDENCE_REF },
      }),
      screen({ target, spec }) {
        if (spec !== null && spec["confirm"] !== confirmation(target)) {
          throw new ConnectorError("invalid_request", "the confirmation does not name the target");
        }
      },
      async plan({ target, spec, before }) {
        const problems = await missing(target, spec, before);
        if (problems.length > 0) throw ineligible(problems);
        return {
          steps: [
            {
              ...{ id: "delete", operationId: product.remove, target, params: {}, body: {} },
              ...{ files: [], observer: "whole", expected: null },
              summary: `delete ${targetKind} ${target.alias} for good`,
              ...{ recoverability: "irreversible", recovery: null, risk: "DESTRUCTIVE" },
            },
          ],
          impact: impact([
            "it cannot be undone; leaving it out of use costs little and can be",
            "users outside this account, and tokens that reach it directly, are not seen",
          ]),
          recoveryLimits: product.limits,
        };
      },
      async recheck({ target, spec, state }) {
        const problems = await missing(target, spec, state);
        if (problems.length > 0) throw ineligible(problems);
      },
    };
  });
}

/** Whether an observed state can be recorded as retired. */
export const isUnused = (state: State): boolean => state !== null && inUse(state) === 0;
