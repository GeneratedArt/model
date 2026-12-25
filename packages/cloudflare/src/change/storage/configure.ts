import { ALIAS_SCHEMA, ConnectorError, type ResourceRef } from "../../core/contracts/index.ts";
import {
  accountOf,
  call,
  closed,
  conflict,
  DAY,
  FOREIGN,
  impact as impactOf,
  integer,
  NOTHING,
  orNull,
  requireState,
  row,
  rows,
  type ChangeKind,
  type JsonObject,
  type Observer,
  type Reader,
  type Row,
} from "../planner/index.ts";
import { queueSettings, RETENTION } from "./create.ts";

/** Whether everything in it is something that a plan can put back. */
const hasOnly = (one: Row, known: readonly string[]) =>
  Object.keys(one).every((key) => known.includes(key));
const isSame = (a: JsonObject, b: JsonObject) => Object.keys(b).every((key) => a[key] === b[key]);

// Queues

type QueueSettings = { deliveryDelay: number; paused: boolean; retentionSeconds: number };

/** What a change does beyond its settings. The way back is judged like the way there. */
type Effect = { readonly risk?: "HIGH" | "DESTRUCTIVE"; readonly notes: readonly string[] };

function queueEffect(from: QueueSettings, to: QueueSettings): Effect {
  const isShorter = to.retentionSeconds < from.retentionSeconds;
  return {
    ...(isShorter ? { risk: "HIGH" as const } : {}),
    notes: [
      ...(isShorter ? ["messages older than the new retention are deleted"] : []),
      ...(to.paused && !from.paused ? ["messages wait, and expire, while it is paused"] : []),
      ...(from.paused && !to.paused ? ["the messages that waited are delivered"] : []),
    ],
  };
}

const queueSettingsOf: Observer = async (reader, target) => ({
  state: queueSettings(row(await reader.read("queues.get", target))),
});

const queueConfigure: ChangeKind<QueueSettings> = {
  ...{ kind: "queue.configure", targetKind: "queue", baseline: "settings" },
  observers: { settings: queueSettingsOf },
  spec: closed({
    ...{ deliveryDelay: integer(0, DAY), paused: { type: "boolean" } },
    retentionSeconds: RETENTION,
  }),
  plan({ target, spec, before }) {
    const old = requireState(before) as QueueSettings;
    if (isSame(old, spec)) return Promise.resolve(NOTHING);
    const settingsCall = (to: QueueSettings, summary: string) => {
      const settings = {
        ...{ delivery_delay: to.deliveryDelay, delivery_paused: to.paused },
        message_retention_period: to.retentionSeconds,
      };
      return call("queues.update", target, { settings }, "settings", { ...to }, summary);
    };
    const { notes, ...risk } = queueEffect(old, spec);
    const recovery = { ...settingsCall(old, "old settings"), ...queueEffect(spec, old) };
    return Promise.resolve({
      steps: [
        {
          ...{ id: "configure", ...settingsCall(spec, "queue settings") },
          ...{ recoverability: "compensable", recovery, ...risk },
        },
      ],
      impact: impactOf(notes),
      recoveryLimits: ["messages that expired or were delivered meanwhile do not come back"],
    });
  },
};

type Consumer = {
  worker: string;
  batchSize: number;
  maxWaitMs: number;
  maxRetries: number;
  retryDelay: number;
  /** Null lets the provider scale. */
  maxConcurrency: number | null;
  /** Null discards what cannot be delivered. */
  deadLetter: string | null;
};

/** Queues of the account by provider name. */
async function queues(reader: Reader, target: ResourceRef) {
  return rows(await reader.read("queues.list", accountOf(target))).map((item) => ({
    name: String(item["queue_name"]),
    alias: reader.aliasOf("queue", target.scopeAlias, String(item["queue_id"])),
  }));
}

function consumerState(
  reader: Reader,
  target: ResourceRef,
  consumer: Row,
  known: Awaited<ReturnType<typeof queues>>,
): Consumer & JsonObject {
  const settings = row(consumer["settings"] ?? {});
  const number = <T>(key: string, otherwise: T) =>
    typeof settings[key] === "number" ? settings[key] : otherwise;
  // The list calls it one thing and the documentation of bindings another.
  const script = consumer["script_name"] ?? consumer["script"];
  const letters = consumer["dead_letter_queue"];
  const isWorker = consumer["type"] === "worker" && typeof script === "string";
  return {
    worker: (isWorker ? reader.aliasOf("worker", target.scopeAlias, script) : null) ?? FOREIGN,
    ...{ batchSize: number("batch_size", 10), maxWaitMs: number("max_wait_time_ms", 5000) },
    ...{ maxRetries: number("max_retries", 3), retryDelay: number("retry_delay", 0) },
    maxConcurrency: number("max_concurrency", null),
    deadLetter:
      typeof letters === "string" && letters !== ""
        ? (known.find(({ name }) => name === letters)?.alias ?? FOREIGN)
        : null,
  };
}

const consumerOf: Observer = async (reader, target) => {
  const found = rows(await reader.read("queues.consumers.list", target));
  const known = await queues(reader, target);
  const outputs = Object.fromEntries(
    known.flatMap(({ name, alias }) => (alias === null ? [] : [[alias, name]])),
  );
  if (found.length > 1) throw conflict("the queue has more than one consumer");
  const [consumer] = found;
  if (consumer === undefined) return { state: null, outputs };
  return { state: consumerState(reader, target, consumer, known), outputs };
};

/** The same state, found by the consumer instead of its queue. */
const consumerItself: Observer = async (reader, target) => {
  const list = rows(await reader.read("queues.list", accountOf(target)));
  const consumer = list
    .flatMap((queue) => rows(queue["consumers"] ?? []))
    .find(
      ({ consumer_id: id }) =>
        reader.aliasOf("queue_consumer", target.scopeAlias, String(id)) === target.alias,
    );
  if (consumer === undefined) return { state: null };
  return { state: consumerState(reader, target, consumer, await queues(reader, target)) };
};

const CONSUMER_SETTINGS = [
  ...["batch_size", "max_wait_time_ms", "max_retries", "retry_delay", "max_concurrency"],
];

/** The alias of the queue's consumer, if a plan can change it and put it back. */
async function requireKnown(reader: Reader, target: ResourceRef): Promise<string> {
  const [current] = rows(await reader.read("queues.consumers.list", target));
  if (!hasOnly(row(current?.["settings"] ?? {}), CONSUMER_SETTINGS)) {
    throw conflict("the consumer has settings that could not be restored");
  }
  const id = String(current?.["consumer_id"]);
  const alias = reader.aliasOf("queue_consumer", target.scopeAlias, id);
  if (alias === null) throw new ConnectorError("policy_denied", "the consumer is not granted");
  return alias;
}

const queueConsumer: ChangeKind<Consumer> = {
  ...{ kind: "queue.consumer", targetKind: "queue", baseline: "consumer" },
  observers: { consumer: consumerOf, consumer_itself: consumerItself },
  spec: closed({
    ...{ worker: ALIAS_SCHEMA, batchSize: integer(1, 100), maxWaitMs: integer(0, 60_000) },
    ...{ maxRetries: integer(0, 100), retryDelay: integer(0, DAY) },
    ...{ maxConcurrency: orNull(integer(1, 250)), deadLetter: orNull(ALIAS_SCHEMA) },
  }),
  screen({ target, spec, isGranted }) {
    if (spec === null) return;
    const refuse = (what: string) => new ConnectorError("policy_denied", what);
    if (!isGranted({ ...target, kind: "worker", alias: spec.worker })) {
      throw refuse("the Worker is not granted");
    }
    if (spec.deadLetter !== null && !isGranted({ ...target, alias: spec.deadLetter })) {
      throw refuse("the dead letter queue is not granted");
    }
    if (spec.deadLetter === target.alias) {
      throw new ConnectorError("conflict", "undeliverable messages would go round in a circle");
    }
  },
  async plan({ target, spec, before, reader }) {
    const old = before as Consumer | null;
    if (old !== null && (old.worker !== spec.worker || old.deadLetter === FOREIGN)) {
      // Taking a queue away from a Worker is not a change of settings, and could not be undone.
      throw conflict("the queue has another consumer, or one this grant cannot describe");
    }
    if (old !== null && isSame(old, spec)) return NOTHING;
    const notes = await checkConsumer(reader, target, spec);

    const body = (to: Consumer): JsonObject => ({
      type: "worker",
      script_name: { $id: "script_name", of: { ...target, kind: "worker", alias: to.worker } },
      ...(to.deadLetter === null
        ? {}
        : { dead_letter_queue: { $see: "consumer", of: { ...target }, output: to.deadLetter } }),
      settings: {
        ...{ batch_size: to.batchSize, max_wait_time_ms: to.maxWaitMs },
        ...{ max_retries: to.maxRetries, retry_delay: to.retryDelay },
        ...(to.maxConcurrency === null ? {} : { max_concurrency: to.maxConcurrency }),
      },
    });
    const risk = lossOf(spec).risk === undefined ? {} : { risk: "HIGH" as const };
    const impact = impactOf(notes, [{ ...target, kind: "worker", alias: spec.worker }]);
    if (old === null) {
      const create = call("queues.consumers.create", target, body(spec), "consumer", spec, "");
      return {
        steps: [
          {
            ...{ id: "connect", ...create, summary: `${spec.worker} reads the queue` },
            ...{ recoverability: "forward_only", recovery: null, ...risk },
          },
        ],
        impact,
        recoveryLimits: ["a consumer is not removed by a recovery; pause the queue to stop it"],
      };
    }
    // The step targets the queue's consumer, but the queue shows its effect.
    const alias = await requireKnown(reader, target);
    const consumer: ResourceRef = { ...target, kind: "queue_consumer", alias };
    const update = (to: Consumer, summary: string) =>
      call("queues.consumers.update", consumer, body(to), "consumer_itself", to, summary);
    return {
      steps: [
        {
          ...{ id: "configure", ...update(spec, "consumer settings") },
          ...{ recoverability: "compensable", ...risk },
          recovery: { ...update(old, "old settings"), ...lossOf(old) },
        },
      ],
      impact,
      recoveryLimits: ["messages that were delivered or discarded meanwhile stay so"],
    };
  },
  async recheck({ target, spec, state, reader }) {
    await checkConsumer(reader, target, spec);
    if (state !== null) await requireKnown(reader, target);
  },
};

/** Without a dead letter queue, messages that fail are lost. */
const lossOf = ({ deadLetter, maxRetries }: Consumer): Effect =>
  deadLetter === null
    ? { risk: "HIGH", notes: [`a message is discarded after ${maxRetries} retries`] }
    : { notes: [] };

/** Refuses what would lose messages or fail later. Returns what a reviewer should know. */
async function checkConsumer(
  reader: Reader,
  target: ResourceRef,
  spec: Consumer,
): Promise<string[]> {
  const scripts = rows(await reader.read("workers.scripts.list", accountOf(target)));
  const script = scripts.find(
    ({ id }) => reader.aliasOf("worker", target.scopeAlias, String(id)) === spec.worker,
  );
  if (script === undefined) throw conflict("the Worker does not exist or is not granted");
  const { handlers } = script;
  if (Array.isArray(handlers) && !handlers.includes("queue")) {
    throw conflict("the Worker has no queue handler");
  }
  const notes = Array.isArray(handlers)
    ? []
    : ["it is not known whether the Worker has a queue handler"];
  if (spec.deadLetter === null) return [...notes, ...lossOf(spec).notes];
  // The provider would silently create a queue that does not exist.
  const known = await queues(reader, target);
  if (!known.some(({ alias }) => alias === spec.deadLetter)) {
    throw conflict("the dead letter queue does not exist or is not granted");
  }
  const seen = new Set([target.alias]);
  for (let next: string | null = spec.deadLetter; next !== null;) {
    if (seen.has(next)) throw conflict("undeliverable messages would go round in a circle");
    seen.add(next);
    const list = await reader.read("queues.consumers.list", { ...target, alias: next });
    const [consumer] = rows(list);
    next = consumer ? consumerState(reader, target, consumer, known).deadLetter : null;
    if (next === FOREIGN) break;
  }
  return notes;
}

// Buckets

const publicAccess: Observer = async (reader, target) => {
  const { enabled } = row(await reader.read("r2.public_access.get", target));
  // A bucket that does not say so must not pass for a closed one.
  if (typeof enabled !== "boolean") {
    throw new ConnectorError("malformed_response", "the bucket does not say whether it is public");
  }
  return { state: { enabled } };
};

const bucketPublic: ChangeKind<{ enabled: boolean }> = {
  ...{ kind: "r2.public_access", targetKind: "r2_bucket", baseline: "access" },
  observers: { access: publicAccess },
  spec: closed({ enabled: { type: "boolean" } }),
  plan({ target, spec: { enabled }, before }) {
    if (requireState(before)["enabled"] === enabled) {
      return Promise.resolve(NOTHING);
    }
    const set = (to: boolean) =>
      call(
        ...(["r2.public_access.update", target, { enabled: to }, "access"] as const),
        ...([{ enabled: to }, to ? "everybody can read the bucket" : "close the bucket"] as const),
      );
    const notesOf = (to: boolean) => [
      to
        ? "every object becomes readable by anybody who knows or guesses its name"
        : "public links to the bucket's managed address stop working",
    ];
    return Promise.resolve({
      steps: [
        {
          ...{ id: "set_access", ...set(enabled) },
          recovery: { ...set(!enabled), notes: notesOf(!enabled) },
          recoverability: enabled ? "compensable" : "reversible",
        },
      ],
      impact: impactOf(notesOf(enabled)),
      recoveryLimits: enabled ? ["what was read or copied meanwhile stays public"] : [],
    });
  },
};

type Rule = {
  id: string;
  enabled: boolean;
  prefix: string;
  deleteAfterDays: number | null;
  abortUploadsAfterDays: number | null;
  infrequentAccessAfterDays: number | null;
};
const RULE_ID = "^[A-Za-z0-9][A-Za-z0-9 ._-]{0,99}$";
const PREFIX = "^[A-Za-z0-9/._-]{0,200}$";

const unclear = () =>
  conflict("a present lifecycle rule cannot be described, so it could not be restored");

/** Refuses a rule that says something a plan could not put back. */
function readRule(rule: Row): Rule {
  const { id, enabled, conditions = {}, ...actions } = rule;
  const { deleteObjectsTransition, abortMultipartUploadsTransition, ...rest } = actions;
  const { storageClassTransitions = [], ...unknown } = rest;
  const transitions = rows(storageClassTransitions);
  const [{ storageClass, ...transition } = {}] = transitions;
  const { prefix = "", ...others } = row(conditions);
  const days = (value: unknown): number | null => {
    if (value === undefined || value === null) return null;
    const { condition = {}, ...more } = row(value);
    const { type, maxAge, ...rest } = row(condition);
    const isPlain = Object.keys(more).length + Object.keys(rest).length === 0;
    if (isPlain && type === "Age" && typeof maxAge === "number" && maxAge % DAY === 0) {
      return maxAge / DAY;
    }
    throw unclear();
  };
  const isKnown =
    Object.keys(unknown).length + Object.keys(others).length === 0 &&
    typeof enabled === "boolean" &&
    transitions.length <= 1 &&
    (transitions.length === 0 || storageClass === "InfrequentAccess") &&
    typeof id === "string" &&
    new RegExp(RULE_ID).test(id) &&
    typeof prefix === "string" &&
    new RegExp(PREFIX).test(prefix);
  if (!isKnown) throw unclear();
  return {
    ...{ id, enabled, prefix },
    deleteAfterDays: days(deleteObjectsTransition),
    abortUploadsAfterDays: days(abortMultipartUploadsTransition),
    infrequentAccessAfterDays: transitions.length === 0 ? null : days(transition),
  };
}

const sentRule = (rule: Rule): JsonObject => {
  const after = (days: number) => ({ condition: { type: "Age", maxAge: days * DAY } });
  const { deleteAfterDays, abortUploadsAfterDays, infrequentAccessAfterDays } = rule;
  return {
    ...{ id: rule.id, enabled: rule.enabled, conditions: { prefix: rule.prefix } },
    ...(deleteAfterDays === null ? {} : { deleteObjectsTransition: after(deleteAfterDays) }),
    ...(abortUploadsAfterDays === null
      ? {}
      : { abortMultipartUploadsTransition: after(abortUploadsAfterDays) }),
    ...(infrequentAccessAfterDays === null
      ? {}
      : {
          storageClassTransitions: [
            { ...after(infrequentAccessAfterDays), storageClass: "InfrequentAccess" },
          ],
        }),
  };
};

function ruleEffect(from: readonly Rule[], to: readonly Rule[]): Effect {
  const same = new Set(from.map((rule) => JSON.stringify(sentRule(rule))));
  const deletes = to.some(
    (rule) =>
      rule.enabled && rule.deleteAfterDays !== null && !same.has(JSON.stringify(sentRule(rule))),
  );
  return {
    ...(deletes ? { risk: "DESTRUCTIVE" as const } : {}),
    notes: [
      ...(deletes ? ["objects that are old enough are deleted soon after the change"] : []),
      "every rule that is not listed is removed",
    ],
  };
}

const byId = (rules: readonly Rule[]) => rules.toSorted((a, b) => (a.id < b.id ? -1 : 1));

const lifecycle: Observer = async (reader, target) => {
  const { rules } = row(await reader.read("r2.lifecycle.get", target));
  return { state: { rules: byId(rows(rules).map(readRule)) } };
};

const orDays = orNull(integer(1, 3650));
const bucketLifecycle: ChangeKind<{ rules: Rule[] }> = {
  ...{ kind: "r2.lifecycle", targetKind: "r2_bucket", baseline: "lifecycle" },
  observers: { lifecycle },
  spec: closed({
    rules: {
      ...{ type: "array", maxItems: 50 },
      items: closed({
        id: { type: "string", pattern: RULE_ID },
        enabled: { type: "boolean" },
        prefix: { type: "string", pattern: PREFIX },
        ...{ deleteAfterDays: orDays, abortUploadsAfterDays: orDays },
        infrequentAccessAfterDays: orDays,
      }),
    },
  }),
  plan({ target, spec, before }) {
    const old = requireState(before) as { rules: Rule[] };
    const rules = byId(spec.rules);
    if (new Set(rules.map(({ id }) => id)).size < rules.length) {
      throw new ConnectorError("invalid_request", "two rules have the same name");
    }
    if (JSON.stringify(rules.map(sentRule)) === JSON.stringify(old.rules.map(sentRule))) {
      return Promise.resolve(NOTHING);
    }
    const set = (to: Rule[], summary: string) => {
      const body = { rules: to.map(sentRule) };
      return call("r2.lifecycle.update", target, body, "lifecycle", { rules: to }, summary);
    };
    const { notes, ...risk } = ruleEffect(old.rules, rules);
    const recovery = { ...set(old.rules, "the former rules"), ...ruleEffect(rules, old.rules) };
    return Promise.resolve({
      steps: [
        {
          ...{ id: "set_rules", ...set(rules, `${rules.length} lifecycle rules`) },
          ...{ recoverability: "compensable", recovery, ...risk },
        },
      ],
      impact: impactOf(notes),
      recoveryLimits: ["objects that a rule deleted or moved are not brought back"],
    });
  },
};

// Databases

const replication: Observer = async (reader, target) => {
  const settings = row(
    row(await reader.read("d1.databases.get", target))["read_replication"] ?? {},
  );
  return { state: { readReplication: settings["mode"] === "auto" } };
};

const REPLICA_NOTES = ["with replicas, a reader without a session may see older data"];

const databaseConfigure: ChangeKind<{ readReplication: boolean }> = {
  ...{ kind: "d1.configure", targetKind: "d1_database", baseline: "replication" },
  observers: { replication },
  spec: closed({ readReplication: { type: "boolean" } }),
  plan({ target, spec: { readReplication }, before }) {
    if (requireState(before)["readReplication"] === readReplication) {
      return Promise.resolve(NOTHING);
    }
    const set = (to: boolean) => {
      const body = { read_replication: { mode: to ? "auto" : "disabled" } };
      const summary = `read replication ${to ? "on" : "off"}`;
      const expected = { readReplication: to };
      return call("d1.databases.update", target, body, "replication", expected, summary);
    };
    return Promise.resolve({
      steps: [
        {
          ...{ id: "configure", ...set(readReplication) },
          recoverability: "reversible",
          recovery: { ...set(!readReplication), notes: REPLICA_NOTES },
        },
      ],
      impact: impactOf(REPLICA_NOTES),
      recoveryLimits: [],
    });
  },
};

export const CONFIGURE_KINDS = [
  ...[queueConfigure, queueConsumer, bucketPublic, bucketLifecycle, databaseConfigure],
] as unknown as readonly ChangeKind[];
