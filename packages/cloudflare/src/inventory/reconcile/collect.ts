import { canonicalize } from "@generatedart/contracts";
import {
  ConnectorError,
  type Context,
  type Outcome,
  type ResourceKind,
  type ResourceRef,
} from "../../index.ts";
import { listZones } from "../accounts/index.ts";
import {
  listAiGateways,
  listContainers,
  listVectorizeIndexes,
  listWorkflows,
} from "../advanced/index.ts";
import {
  type Attribute,
  CUSTOM_DOMAIN,
  type Edge,
  type EdgeType,
  type Evidence,
  type InventoryHost,
  isLocalName,
  type Issue,
  keyOf,
  type ListInput,
  localKey,
  MAX_LIMIT,
  type Node,
  NOT_LISTED,
  type Parts,
  platformPart,
  routeOf,
  short,
  type Tool,
} from "../graph/index.ts";
import { inspectAccessPolicies, inspectZeroTrust, listDnsRecords } from "../network/index.ts";
import {
  inspectDurableObject,
  inspectQueue,
  listD1Databases,
  listKvNamespaces,
  listR2Buckets,
} from "../storage/index.ts";
import {
  type Binding,
  getWorkerConfiguration,
  inspectWorkerDeployment,
  listPagesProjects,
  listWorkers,
} from "../workers/index.ts";

/** What the provider said under one grant revision. */
export interface Observation {
  readonly projectKey: string;
  readonly principalId: string;
  readonly grantRevision: string;
  readonly takenAt: number;
  readonly parts: Parts;
  /**
   * Relations that were read to their end, as `<key>#bindings`. Only there is absence a fact. Routes
   * are read zone by zone: `<Worker>#routes <zone>`.
   */
  readonly complete: ReadonlySet<string>;
  /** What was not read about something that was, as `<key>#<field>` or `<key>#<tool>`. */
  readonly unread: ReadonlySet<string>;
  /** Parts that no adapter could read. */
  readonly missing: readonly string[];
}

type Summary = { ref: ResourceRef };
type ListTool = Tool<ListInput & { accountAlias: string }, Summary[]>;
const LISTS: [ResourceKind, ListTool][] = [
  ["zone", listZones],
  ["worker", listWorkers],
  ["pages_project", listPagesProjects],
  ["d1_database", listD1Databases],
  ["r2_bucket", listR2Buckets],
  ["kv_namespace", listKvNamespaces],
  ["vectorize_index", listVectorizeIndexes],
  ["ai_gateway", listAiGateways],
  ["workflow", listWorkflows],
  ["container", listContainers],
  ["gateway_rule", inspectZeroTrust],
];

/** Text that a person chose, and `buildsId`, which says whether we know that ID. */
const FREE = ["buildsId", "className", "name", "variables"];
/** How something behaves. The provider always has a value, so an answer without one is not whole. */
const OPERATIONAL = [
  ...["deliveryPaused", "paused", "proxied", "requiresAuthentication", "retentionSeconds"],
  ...["storesRequests", "ttl", "version", "workerDeleted"],
  // Null when the Worker is not granted, and then it may be another one each time.
  "worker",
];
const isReference = (value: object): value is ResourceRef => "alias" in value && "kind" in value;
const isPlain = (value: unknown): value is Attribute =>
  value === null ||
  ["string", "number", "boolean"].includes(typeof value) ||
  (Array.isArray(value) && value.every((v) => typeof v === "string"));

/** Whether an adapter says in here that it could not, or may not, tell. */
function isOpen(value: unknown): boolean {
  if (typeof value !== "object" || value === null) {
    return value === null || value === "unknown" || value === "not_granted";
  }
  return !isReference(value) && Object.values(value).some(isOpen);
}
/** One line for a value that has parts, so that a change in any of them is seen. */
function lineOf(value: unknown): string {
  const text = JSON.stringify(value, (_, part: unknown) =>
    typeof part === "object" && part !== null && isReference(part) ? keyOf(part) : part,
  );
  return text.length > 400 ? short(text) : text;
}

interface Facts {
  attributes: Record<string, Attribute>;
  /** Fields that cannot be compared, whatever stands in them. */
  unread: string[];
}
/**
 * Everything that an adapter reports, except what `elsewhere` names. Nothing may be dropped
 * silently, because a change in it would then look like a match.
 */
function factsOf(summary: object, elsewhere: readonly string[] = []): Facts {
  const attributes: Facts["attributes"] = {};
  const unread: string[] = [];
  for (const [field, value] of Object.entries(summary) as [string, unknown][]) {
    if (field === "ref" || elsewhere.includes(field)) continue;
    if (!isPlain(value)) {
      attributes[field] = Array.isArray(value) ? value.map(lineOf) : lineOf(value);
      if (isOpen(value)) unread.push(field);
      continue;
    }
    // Adapters say `unknown` for any value they do not recognise, so two of them may differ.
    const vague = !FREE.includes(field) && [value].flat().includes("unknown");
    // The order of names means nothing. Only policies apply in order, and they have parts.
    attributes[field] = vague ? null : Array.isArray(value) ? value.toSorted() : value;
    if (vague || (value === null && OPERATIONAL.includes(field))) unread.push(field);
  }
  return { attributes, unread };
}

/** What an adapter leaves out. If it can change unseen, nobody may call the resource equal. */
function withheld({ kind }: ResourceRef, { attributes }: Facts): string[] {
  if (kind === "access_app") return ["conditions"];
  // Neither the conditions nor the settings are reported, and no time says when they changed.
  if (kind === "gateway_rule") return ["conditions", "settings"];
  // The time of the last change speaks for the content.
  return kind === "dns_record" && attributes["modifiedAt"] === null ? ["content"] : [];
}

const codeOf = (outcome: Outcome<unknown>): string => outcome.error?.code ?? "incomplete";

export const routeKey = (hostname: string): string =>
  localKey("worker_route", isLocalName(hostname) ? hostname : short(hostname));

const BINDING_EDGE: Partial<Record<string, EdgeType>> = {
  queue: "produces_to",
  service: "calls_service",
};
const BINDING_KIND: Partial<Record<string, ResourceKind>> = {
  d1: "d1_database",
  service: "worker",
  vectorize: "vectorize_index",
};

const isPlatform = ({ type }: Binding): boolean => type === "browser" || type === "ai";

class Collector {
  readonly #host: InventoryHost;
  readonly #context: Context;
  readonly #revision: string;
  readonly #nodes = new Map<string, Node>();
  readonly #edges: Edge[] = [];
  readonly #issues: Issue[] = [];
  readonly missing: string[] = [];
  readonly complete = new Set<string>();
  readonly unread = new Set<string>();

  constructor(host: InventoryHost, context: Context, revision: string) {
    this.#host = host;
    this.#context = context;
    this.#revision = revision;
  }

  get parts(): Parts {
    return { nodes: [...this.#nodes.values()], edges: this.#edges, issues: this.#issues };
  }

  async #ask<I, O>(tool: Tool<I, O>, input: I, about: string) {
    const outcome = await tool.run(this.#host, this.#context, input);
    const { missing } = outcome.provenance.coverage;
    const parts = outcome.data === null ? [codeOf(outcome)] : missing;
    this.missing.push(...parts.map((part) => `${tool.name} ${about}: ${part}`.slice(0, 200)));
    return { outcome, evidence: this.#evidence(tool.name, outcome) };
  }

  #evidence(tool: string, { provenance }: Outcome<unknown>): Evidence {
    return {
      origin: "provider",
      evidenceClass: provenance.evidenceClass,
      tool,
      grantRevision: this.#revision,
      requestId: provenance.providerRequestId,
    };
  }

  /** Adds what one tool said about a resource to what others said. */
  #observe(ref: ResourceRef, facts: Facts, from: Evidence, at: string) {
    const key = keyOf(ref);
    const { attributes } = facts;
    for (const field of [...facts.unread, ...withheld(ref, facts)]) {
      this.unread.add(`${key}#${field}`);
    }
    const known = this.#nodes.get(key);
    const settled = known?.state === "observed" ? known : null;
    // A tool that does not know a value takes nothing away from one that did.
    const joined: Record<string, Attribute> = { ...attributes, ...settled?.attributes };
    for (const [field, value] of Object.entries(attributes)) {
      const other = joined[field] ?? null;
      if (value === null || this.unread.has(`${key}#${field}`)) continue;
      const agree = other === null || canonicalize(other) === canonicalize(value);
      joined[field] = agree ? value : null;
      // Two tools contradict each other, so neither is believed.
      if (!agree) this.unread.add(`${key}#${field}`);
    }
    this.#nodes.set(key, {
      ...{ key, kind: ref.kind, ref, parent: null, origin: "provider", state: "observed" },
      reason: null,
      attributes: joined,
      evidence: [...(settled?.evidence ?? []), from],
      // The oldest answer decides how fresh the node is.
      observedAt: settled?.observedAt != null && settled.observedAt < at ? settled.observedAt : at,
    });
  }

  #unread(ref: ResourceRef, reason: string, evidence: Evidence): void {
    const key = keyOf(ref);
    // Another tool may know the resource. Then this one's part of it is what is not known.
    if (evidence.origin === "provider") this.unread.add(`${key}#${evidence.tool}`);
    if (this.#nodes.has(key)) return;
    this.#nodes.set(key, {
      ...{ key, kind: ref.kind, ref, parent: null, origin: "provider", reason, attributes: {} },
      // Not in a complete list: something granted is gone, or was never there.
      state: reason === "not_listed" ? "unknown" : "unavailable",
      evidence: [evidence],
      observedAt: null,
    });
  }

  #edge(from: string, type: EdgeType, to: string, evidence: Evidence, more: Partial<Edge> = {}) {
    this.#edges.push({
      ...{ from, type, to, via: null, origin: "provider", state: "observed", reason: null },
      attributes: {},
      evidence: [evidence],
      ...more,
    });
  }

  async list<I extends ListInput>(
    kind: ResourceKind,
    scopeAlias: string,
    tool: Tool<I, Summary[]>,
    input: I,
  ): Promise<void> {
    const granted = this.#host.directory.granted(this.#context, kind, scopeAlias);
    const left = new Map(granted.map((ref) => [keyOf(ref), ref]));
    let cursor: string | null = null;
    while (left.size > 0) {
      const asked: I = { ...input, limit: MAX_LIMIT, ...(cursor === null ? {} : { cursor }) };
      const { outcome, evidence } = await this.#ask(tool, asked, `in ${scopeAlias}`);
      const { observedAt, coverage } = outcome.provenance;
      for (const item of outcome.data ?? []) {
        left.delete(keyOf(item.ref));
        this.#observe(item.ref, factsOf(item), evidence, observedAt);
      }
      cursor = outcome.nextCursor;
      if (cursor !== null && outcome.status === "ok") continue;
      for (const ref of left.values()) {
        const about = `${ref.kind}/${ref.alias}: `;
        const said = coverage.missing.find((m) => m.startsWith(about))?.slice(about.length);
        const reason = said === NOT_LISTED ? "not_listed" : said;
        this.#unread(ref, reason ?? codeOf(outcome), evidence);
      }
      return;
    }
  }

  async worker(ref: ResourceRef): Promise<void> {
    const key = keyOf(ref);
    const settings = await this.#ask(getWorkerConfiguration, { workerAlias: ref.alias }, ref.alias);
    const { data, provenance } = settings.outcome;
    if (data !== null) {
      const { evidence } = settings;
      const { observedAt, coverage } = provenance;
      const lost = (...parts: string[]) =>
        coverage.missing.some((m) => parts.some((part) => m.startsWith(`${part}: `)));
      // These become links. A binding that points at nothing we follow stays a field.
      const facts = factsOf(data, ["bindings", "routes", "domains"]);
      const { attributes } = facts;
      attributes["otherBindings"] = data.bindings
        .filter((b) => b.targetState === "none" && !isPlatform(b))
        .map(({ name, type }) => `${name}: ${type}`)
        .sort();
      if (lost("binding", "workers.settings.get")) {
        // Half a list would look like a different one.
        for (const field of ["variables", "compatibilityFlags", "secrets", "otherBindings"]) {
          attributes[field] = null;
          this.unread.add(`${key}#${field}`);
        }
      } else {
        this.complete.add(`${key}#bindings`);
      }
      if (data.crons === null) this.unread.add(`${key}#crons`);
      this.#observe(ref, facts, evidence, observedAt);
      for (const binding of data.bindings) this.#binding(key, binding, evidence, observedAt);
      const places = [
        ...(data.routes ?? []).map(({ zone, pattern }) => ({
          zone,
          ...routeOf(pattern),
          more: {},
        })),
        ...(data.domains ?? []).map(({ zone, hostname, enabled }) => ({
          ...{ zone, hostname: hostname.toLowerCase(), pattern: CUSTOM_DOMAIN },
          more: { enabled },
        })),
      ];
      for (const { zone, hostname, pattern, more } of places) {
        const route = routeKey(hostname);
        this.#nodes.set(route, {
          ...{ key: route, kind: "worker_route", ref: null, parent: key, origin: "provider" },
          ...{ state: "observed", reason: null, attributes: { hostname }, evidence: [evidence] },
          observedAt,
        });
        this.#edge(route, "routes_to", key, evidence, { via: pattern, attributes: more });
        this.#edge(keyOf(zone), "has_route", route, evidence);
      }
      const { directory } = this.#host;
      for (const zone of directory.granted(this.#context, "zone", ref.scopeAlias)) {
        const part = `routes of zone/${zone.alias}`;
        if (!lost(part)) this.complete.add(`${key}#routes ${keyOf(zone)}`);
      }
      if (!lost("domains", "domain")) this.complete.add(`${key}#domains`);
    } else {
      this.unread.add(`${key}#${getWorkerConfiguration.name}`);
    }
    const input = { workerAlias: ref.alias, limit: 1 };
    const served = await this.#ask(inspectWorkerDeployment, input, ref.alias);
    const [active] = served.outcome.data?.deployments ?? [];
    if (active?.active === true) {
      const { traffic, versions } = active;
      // A share of a version nobody can name would look the same for every version.
      const named = versions.every((v) => v.number !== null);
      const shares = named ? versions.map((v) => `${v.number}: ${v.percentage}%`) : null;
      const { observedAt: at, coverage } = served.outcome.provenance;
      if (!named) {
        this.unread.add(`${key}#versions`);
        if (coverage.missing.length === 0) {
          this.missing.push(`${inspectWorkerDeployment.name} ${ref.alias}: version number`);
        }
      }
      this.#observe(ref, factsOf({ traffic, versions: shares }), served.evidence, at);
      // The provider names versions. Nothing it returned says which commit they come from.
      const issue = { subjects: [key], evidence: [served.evidence] };
      this.#issues.push({ code: "release_unknown", ...issue });
    } else if (served.outcome.status !== "ok") {
      this.unread.add(`${key}#${inspectWorkerDeployment.name}`);
    }
  }

  #binding(from: string, binding: Binding, evidence: Evidence, at: string): void {
    const { name, type, target, targetState } = binding;
    const edge = BINDING_EDGE[type] ?? "uses";
    if (targetState === "none") {
      if (!isPlatform(binding)) return;
      const part = platformPart(type === "ai" ? "workers_ai" : "browser", from);
      this.#nodes.set(part.key, {
        ...{ ...part, parent: from, origin: "provider", state: "observed", reason: null },
        ...{ attributes: {}, evidence: [evidence], observedAt: at },
      });
      this.#edge(from, edge, part.key, evidence, { via: name });
      return;
    }
    if (target !== null) {
      this.#edge(from, edge, keyOf(target), evidence, { via: name });
      return;
    }
    // It points at something. The caller may know that much about its own Worker, and no more.
    const kind = BINDING_KIND[type] ?? (type === "unknown" ? "worker" : (type as ResourceKind));
    const key = localKey(kind, `unidentified.${short(`${from} ${name}`)}`);
    this.#nodes.set(key, {
      ...{ key, kind, ref: null, parent: from, origin: "provider", state: "unknown" },
      ...{ reason: targetState, attributes: {}, evidence: [evidence], observedAt: null },
    });
    this.#edge(from, edge, key, evidence, { via: name, state: "unknown", reason: targetState });
  }

  async queue(ref: ResourceRef): Promise<void> {
    const key = keyOf(ref);
    const { outcome, evidence } = await this.#ask(
      inspectQueue,
      { queueAlias: ref.alias },
      ref.alias,
    );
    const { data, provenance } = outcome;
    if (data === null) {
      this.#unread(ref, codeOf(outcome), evidence);
      return;
    }
    const lost = /^(consumers|queues\.consumers\.list|queues\.get): /;
    const whole = !provenance.coverage.missing.some((m) => lost.test(m));
    // Without the parts that do not apply, whatever is still null was left out.
    const consumers = data.consumers?.map(({ worker, deadLetterQueue, ...rest }) => ({
      ...rest,
      ...(rest.type === "worker" ? { worker } : {}),
      ...(rest.deadLetter === "granted" ? { deadLetterQueue } : {}),
    }));
    const facts = factsOf({ ...data, consumers: whole ? (consumers ?? null) : null });
    for (const field of ["consumers", "producers"]) {
      const cut = provenance.coverage.missing.some((m) => m.startsWith(`${field}: `));
      // Part of a list would look like a different one.
      if (cut) facts.attributes[field] = null;
      const lines = facts.attributes[field];
      if (Array.isArray(lines)) lines.sort();
      else facts.unread.push(field);
    }
    this.#observe(ref, facts, evidence, provenance.observedAt);
    if (whole && data.consumers !== null) this.complete.add(`${key}#consumers`);
    for (const { worker, deadLetterQueue, batchSize, maxWaitMs, maxRetries } of data.consumers ??
      []) {
      if (worker !== null) {
        // Wrangler writes seconds.
        const maxBatchTimeout = maxWaitMs === null ? null : maxWaitMs / 1000;
        const limits = { maxBatchSize: batchSize, maxBatchTimeout, maxRetries };
        this.#edge(key, "consumed_by", keyOf(worker), evidence, { attributes: limits });
      }
      if (deadLetterQueue !== null) {
        this.#edge(key, "dead_letters_to", keyOf(deadLetterQueue), evidence);
      }
    }
  }

  async detail<I, O extends Summary>(ref: ResourceRef, tool: Tool<I, O>, input: I): Promise<void> {
    const { outcome, evidence } = await this.#ask(tool, input, ref.alias);
    if (outcome.data === null) {
      // Only a list that was read says that something is gone. A 404 may be about the list itself.
      const gone = outcome.provenance.coverage.missing.includes(
        `${ref.kind}/${ref.alias}: ${NOT_LISTED}`,
      );
      this.#unread(ref, gone ? "not_listed" : codeOf(outcome), evidence);
    } else {
      const facts = factsOf(outcome.data);
      const more = outcome.nextCursor !== null;
      if (more) this.missing.push(`${tool.name} ${ref.alias}: more pages`);
      const { missing } = outcome.provenance.coverage;
      if (more || missing.some((m) => !m.startsWith("application type: "))) {
        for (const [field, value] of Object.entries(facts.attributes)) {
          if (!Array.isArray(value)) continue;
          facts.attributes[field] = null;
          facts.unread.push(field);
        }
      }
      this.#observe(ref, facts, evidence, outcome.provenance.observedAt);
    }
  }
}

/**
 * Asks every adapter about what the caller was granted. One that fails costs its own part. If the
 * grant changes on the way, everything is thrown away, because parts of two grants do not fit.
 */
export async function collect(host: InventoryHost, context: Context): Promise<Observation> {
  const { directory, clock } = host;
  const accounts = directory.granted(context, "account", null);
  const [first] = accounts;
  const revisionNow = () =>
    first === undefined ? null : (directory.resolve(context, first)?.grantRevision ?? null);
  const grantRevision = revisionNow();
  if (grantRevision === null) throw new ConnectorError("policy_denied", "no account is granted");
  const takenAt = clock.now();
  const collector = new Collector(host, context, grantRevision);
  const all = (kind: ResourceKind) => directory.granted(context, kind, null);

  for (const { alias } of accounts) {
    for (const [kind, tool] of LISTS) {
      await collector.list(kind, alias, tool, { accountAlias: alias });
    }
  }
  for (const { alias } of all("zone")) {
    await collector.list("dns_record", alias, listDnsRecords, { zoneAlias: alias });
  }
  for (const ref of all("worker")) await collector.worker(ref);
  for (const ref of all("queue")) await collector.queue(ref);
  for (const ref of all("durable_object_namespace")) {
    await collector.detail(ref, inspectDurableObject, { namespaceAlias: ref.alias });
  }
  for (const ref of all("access_app")) {
    await collector.detail(ref, inspectAccessPolicies, {
      applicationAlias: ref.alias,
      limit: MAX_LIMIT,
    });
  }
  if (revisionNow() !== grantRevision) {
    throw new ConnectorError("stale_state", "the grant changed while the inventory was read");
  }
  const { parts, complete, unread, missing } = collector;
  const { projectKey, principalId } = context;
  return { projectKey, principalId, grantRevision, takenAt, parts, complete, unread, missing };
}
