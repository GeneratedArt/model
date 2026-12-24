import { sha256, structuredDigest } from "@generatedart/contracts";
import { parseJsonc, parseToml, type TomlTable, type TomlValue } from "./config.ts";
import { ConnectorError, type Context, type ResourceKind, type ResourceRef } from "../../index.ts";
import type { InventoryDirectory } from "./adapter.ts";
import {
  type Attribute,
  type Edge,
  type EdgeType,
  type Evidence,
  type EvidenceClass,
  isLocalName,
  type Issue,
  keyOf,
  LOCAL_KINDS,
  localKey,
  type Node,
  type NodeKind,
  type Parts,
  type State,
} from "./graph.ts";

export interface SourceFile {
  path: string;
  text: string;
}
export interface SourceSnapshot {
  repository: string;
  /** Full commit SHA. A branch name would not say which bytes were read. */
  revision: string;
  files: SourceFile[];
  /** Whether the files come from a real commit or were made up for a test. */
  evidenceClass: EvidenceClass;
  /** The Wrangler environment, or null for the top level of each file. */
  wranglerEnvironment: string | null;
}

/** The reference a grant gives to what a configuration file names, by its ID or by its name. */
export type Names = (kind: ResourceKind, value: string) => ResourceRef | null;

/** Looks in every account the grant lists. Two answers are no answer. */
/** What Wrangler files know by a name that is not its ID. */
const NAMED: readonly ResourceKind[] = ["queue", "zone", "durable_object_namespace"];

export function namesOf(directory: InventoryDirectory, context: Context): Names {
  const accounts = directory.granted(context, "account", null);
  return (kind, value) => {
    const found = accounts
      .map(
        ({ alias }) =>
          directory.aliasOf(context, kind, alias, value) ??
          (NAMED.includes(kind) ? directory.aliasOfName(context, kind, alias, value) : null),
      )
      .filter((ref) => ref !== null);
    return found.length === 1 ? (found[0] ?? null) : null;
  };
}

/** Stands for an ID in a local name. It can be compared, and it does not reveal the ID. */
export const short = (value: string): string =>
  structuredDigest("cloudflare/local-name/v1", value).slice(7, 23);

const table = (v: TomlValue | undefined): TomlTable =>
  typeof v === "object" && !Array.isArray(v) ? v : {};
const tables = (v: TomlValue | undefined): TomlTable[] => (Array.isArray(v) ? v.map(table) : []);
const string = (v: TomlValue | undefined): string | null =>
  typeof v === "string" && v !== "" ? v : null;
const strings = (v: TomlValue | undefined): string[] =>
  Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
const scalar = (v: TomlValue | undefined): number | null => (typeof v === "number" ? v : null);

/** Keys that name another resource. A named environment has only the ones it declares itself. */
const BINDINGS = [
  "d1_databases",
  "kv_namespaces",
  "r2_buckets",
  "queues",
  "durable_objects",
  "services",
  "vectorize",
  "workflows",
  "browser",
  "ai",
  "vars",
] as const;
/** Keys that name no other resource, or that we read elsewhere. */
const OTHER = new Set(
  `$schema name main compatibility_date compatibility_flags observability assets build routes route
  triggers env workers_dev preview_urls migrations account_id limits placement minify
  upload_source_maps logpush send_metrics keep_vars no_bundle rules tsconfig dev`.split(/\s+/),
);
/** Zeros, angle brackets and the usual stand-in words, where a real ID belongs. */
const isPlaceholder = (id: string): boolean =>
  /[<>]|^[0-]+$|^x+$|^(todo|tbd|changeme)|replace|placeholder|your[-_ ]/i.test(id);

/**
 * Reads what a repository intends. Everything it returns is `configured` at best. It reports what it
 * cannot read and never fills a gap from another environment.
 */
export function readSource(source: SourceSnapshot, names: Names = () => null): Parts {
  if (!/^[0-9a-f]{40}$/.test(source.revision)) throw new TypeError("a full commit SHA is needed");
  if (source.files.length > 200) throw new TypeError("too many source files");
  return new Reader(source, names).read();
}

/** Something of the platform that a Worker uses and that has no identity beyond the Worker's. */
export function platformPart(kind: (typeof LOCAL_KINDS)[number], worker: string): Identity {
  return { key: localKey(kind, worker.split("/")[2] ?? ""), kind, ref: null };
}

/** Marks the whole hostname as the Worker's. No route pattern can read like this. */
export const CUSTOM_DOMAIN = "custom_domain";
/** One spelling for a route pattern: no scheme, and the hostname in small letters. */
export function routeOf(written: string): { hostname: string; pattern: string } {
  const [host = "", ...path] = written.replace(/^https?:\/\//i, "").split("/");
  const hostname = host.toLowerCase();
  return { hostname, pattern: [hostname, ...path].join("/") };
}
interface Route {
  hostname: string;
  via: string;
  zone: string | null;
}

type SourceEvidence = Extract<Evidence, { origin: "source" }>;
type Identity = Pick<Node, "key" | "kind" | "ref">;

interface WorkerConfig {
  file: SourceFile;
  config: TomlTable;
  evidence: Evidence;
}

class Reader {
  readonly #source: SourceSnapshot;
  readonly #names: Names;
  readonly #nodes: Node[] = [];
  readonly #edges: Edge[] = [];
  readonly #issues: Issue[] = [];
  /** Which queues have a sender, and which Workers say they read each one. */
  readonly #queues = new Map<
    string,
    { evidence: Evidence[]; readers: Edge[]; deadLetter: boolean }
  >();

  #unresolved = false;
  /** Workers that others call. */
  readonly #services: Node[] = [];

  constructor(source: SourceSnapshot, names: Names) {
    this.#source = source;
    this.#names = names;
  }

  read(): Parts {
    const workers: WorkerConfig[] = [];
    for (const file of [...this.#source.files].sort((a, b) => (a.path < b.path ? -1 : 1))) {
      if (!/^[A-Za-z0-9._/-]+$/.test(file.path) || file.path.split("/").includes("..")) {
        throw new TypeError("a source path is malformed");
      }
      const evidence = this.#evidence(file);
      if (/(^|\/)wrangler\.(toml|jsonc?)$/.test(file.path)) {
        try {
          if (file.text.length > 256 * 1024) throw new Error("too large");
          const config = file.path.endsWith(".toml") ? parseToml(file.text) : parseJsonc(file.text);
          if (string(config["name"]) === null) throw new Error("no name");
          const base = string(config["name"]) ?? "";
          const suffix = this.#source.wranglerEnvironment;
          const name =
            this.#settings(config)?.name ?? (suffix === null ? base : `${base}-${suffix}`);
          const declaredBy = this.#identify("worker", name).key;
          workers.push({ file, config, evidence: { ...evidence, declaredBy } });
        } catch {
          this.#issue("unreadable_source", [], evidence);
        }
      } else {
        this.#other(file, evidence);
      }
    }
    // Hostnames first, so that a variable can be matched to a route in any file.
    const hosts = this.#hosts(workers);
    for (const worker of workers) this.#worker(worker, hosts);
    this.#settleQueues();
    this.#settleServices();
    if (this.#unresolved) {
      this.#issues.push({ code: "name_unresolved", subjects: [], evidence: [] });
    }
    return { nodes: this.#nodes, edges: this.#edges, issues: this.#issues };
  }

  #evidence(file: SourceFile): SourceEvidence {
    const { repository, revision, evidenceClass } = this.#source;
    return {
      origin: "source",
      evidenceClass,
      repository,
      revision,
      path: file.path,
      content: sha256(file.text),
      declaredBy: null,
    };
  }

  #issue(code: string, subjects: string[], evidence: Evidence): void {
    this.#issues.push({ code, subjects, evidence: [evidence] });
  }

  #find(kind: NodeKind, value: string): ResourceRef | null {
    try {
      return this.#names(kind as ResourceKind, value);
    } catch (error) {
      if (!(error instanceof ConnectorError) || error.code !== "operation_disabled") throw error;
      // Whether it is granted cannot be told, so nobody may conclude anything from its absence.
      this.#unresolved = true;
      return null;
    }
  }

  /** The granted reference for this resource, or else a local name that nobody can ask for. */
  #identify(kind: NodeKind, value: string, readable = true): Identity {
    const ref = LOCAL_KINDS.some((k) => k === kind) ? null : this.#find(kind, value);
    if (ref !== null) return { key: keyOf(ref), kind, ref };
    const name = readable && isLocalName(value) ? value : short(value);
    return { key: localKey(kind, name), kind, ref };
  }

  #node(
    identity: Identity,
    evidence: Evidence,
    attributes: Record<string, Attribute> = {},
    more: { state?: State; reason?: string; parent?: string } = {},
  ): string {
    this.#nodes.push({
      ...identity,
      origin: "source",
      state: more.state ?? "configured",
      reason: more.reason ?? null,
      parent: identity.ref === null ? (more.parent ?? null) : null,
      attributes,
      evidence: [evidence],
      observedAt: null,
    });
    return identity.key;
  }

  #edge(
    from: string,
    type: EdgeType,
    to: string,
    evidence: Evidence,
    extra: Partial<Pick<Edge, "via" | "state" | "reason" | "attributes">> = {},
  ): Edge {
    const edge: Edge = {
      from,
      to,
      type,
      via: null,
      origin: "source",
      state: "configured",
      reason: null,
      attributes: {},
      evidence: [evidence],
      ...extra,
    };
    this.#edges.push(edge);
    return edge;
  }

  /** The Worker's settings in the chosen environment, or null when the file does not declare it. */
  #settings(config: TomlTable): { name: string; own: TomlTable } | null {
    const base = string(config["name"]) ?? "";
    const wanted = this.#source.wranglerEnvironment;
    if (wanted === null) return { name: base, own: config };
    const environments = table(config["env"]);
    if (!Object.hasOwn(environments, wanted)) return null;
    const own = table(environments[wanted]);
    return { name: string(own["name"]) ?? `${base}-${wanted}`, own };
  }

  #routes(config: TomlTable, own: TomlTable): Route[] {
    const from = [own, config].find((c) => c["routes"] !== undefined || c["route"] !== undefined);
    const listed = Array.isArray(from?.["routes"]) ? from["routes"] : [];
    return [...listed, ...(from?.["route"] === undefined ? [] : [from["route"]])].flatMap(
      (item) => {
        const place = routeOf(string(item) ?? string(table(item)["pattern"]) ?? "");
        if (place.hostname === "") return [];
        const via = table(item)["custom_domain"] === true ? CUSTOM_DOMAIN : place.pattern;
        return [{ hostname: place.hostname, via, zone: string(table(item)["zone_name"]) }];
      },
    );
  }

  #hosts(workers: WorkerConfig[]): Map<string, { worker: Identity; here: boolean }[]> {
    const hosts = new Map<string, { worker: Identity; here: boolean }[]>();
    for (const { config } of workers) {
      const base = string(config["name"]) ?? "";
      const variants = [
        [null, config] as const,
        ...Object.entries(table(config["env"])).map(([k, v]) => [k, table(v)] as const),
      ];
      for (const [name, own] of variants) {
        const deployed = name === null ? base : (string(own["name"]) ?? `${base}-${name}`);
        for (const { hostname } of this.#routes(name === null ? config : {}, own)) {
          const known = hosts.get(hostname) ?? [];
          known.push({
            worker: this.#identify("worker", deployed),
            here: name === this.#source.wranglerEnvironment,
          });
          hosts.set(hostname, known);
        }
      }
    }
    return hosts;
  }

  #worker(worker: WorkerConfig, hosts: Map<string, { worker: Identity; here: boolean }[]>): void {
    const { config, evidence } = worker;
    const settings = this.#settings(config);
    if (settings === null) {
      const base = string(config["name"]) ?? "";
      const deployed = `${base}-${this.#source.wranglerEnvironment ?? ""}`;
      const reason = "environment_not_declared";
      const worker = this.#identify("worker", deployed);
      this.#issue(
        reason,
        [this.#node(worker, evidence, {}, { state: "unknown", reason })],
        evidence,
      );
      return;
    }
    const { name, own } = settings;
    const inherited = (key: string) => own[key] ?? config[key];
    const vars = table(own["vars"]);
    const self = this.#node(this.#identify("worker", name), evidence, {
      compatibilityDate: string(inherited("compatibility_date")),
      compatibilityFlags: strings(inherited("compatibility_flags")).sort(),
      crons: strings(table(inherited("triggers"))["crons"]),
      // Names only. A value could be anything.
      variables: Object.keys(vars).sort(),
    });
    if (own !== config) {
      const dropped = BINDINGS.filter((k) => config[k] !== undefined && own[k] === undefined);
      if (dropped.length > 0) this.#issue("binding_not_inherited", [self], evidence);
    }
    const known = new Set<string>([...BINDINGS, ...OTHER]);
    if (Object.keys(own).some((key) => !known.has(key))) {
      this.#issue("setting_not_modelled", [self], evidence);
    }

    /** Adds what a binding points at. `value` is the ID or name the provider knows it by. */
    const bind = (kind: ResourceKind, item: TomlTable, value: string | null, readable = true) => {
      const via = string(item["binding"]) ?? string(item["name"]);
      if (value !== null && !isPlaceholder(value)) {
        return { to: this.#node(this.#identify(kind, value, readable), evidence), via };
      }
      const name = `unidentified.${short(`${self} ${via ?? ""}`)}`;
      const to = this.#node(
        { key: localKey(kind, name), kind, ref: null },
        evidence,
        {},
        {
          state: "unknown",
          reason: "placeholder",
          parent: self,
        },
      );
      this.#issue("placeholder_binding", [self, to], evidence);
      return { to, via };
    };
    for (const [key, kind, field, readable] of [
      ["d1_databases", "d1_database", "database_id", false],
      ["kv_namespaces", "kv_namespace", "id", false],
      ["r2_buckets", "r2_bucket", "bucket_name", true],
      ["vectorize", "vectorize_index", "index_name", true],
      ["workflows", "workflow", "name", true],
    ] as const) {
      for (const item of tables(own[key])) {
        const { to, via } = bind(kind, item, string(item[field]), readable);
        this.#edge(self, "uses", to, evidence, { via });
      }
    }
    for (const item of tables(own["services"])) {
      const { to, via } = bind("worker", item, string(item["service"]));
      // The Worker may have a file here, which then describes it. See #settleServices.
      const target = this.#nodes.pop();
      if (target !== undefined) this.#services.push(target);
      this.#edge(self, "calls_service", to, evidence, { via });
    }
    for (const item of tables(table(own["durable_objects"])["bindings"])) {
      const className = string(item["class_name"]);
      const script = string(item["script_name"]) ?? name;
      const { to, via } = bind(
        "durable_object_namespace",
        item,
        className === null ? null : `${script}.${className}`,
      );
      this.#edge(self, "uses", to, evidence, { via });
    }
    for (const [key, kind] of [
      ["browser", "browser"],
      ["ai", "workers_ai"],
    ] as const) {
      if (own[key] === undefined) continue;
      const to = this.#node(platformPart(kind, self), evidence, {}, { parent: self });
      this.#edge(self, "uses", to, evidence, { via: string(table(own[key])["binding"]) });
    }

    const queues = table(own["queues"]);
    for (const item of tables(queues["producers"])) {
      const { to, via } = bind("queue", item, string(item["queue"]));
      this.#queue(to, evidence);
      this.#edge(self, "produces_to", to, evidence, { via });
    }
    for (const item of tables(queues["consumers"])) {
      const { to } = bind("queue", item, string(item["queue"]));
      const reader = this.#edge(to, "consumed_by", self, evidence, {
        attributes: {
          maxBatchSize: scalar(item["max_batch_size"]),
          maxBatchTimeout: scalar(item["max_batch_timeout"]),
          maxRetries: scalar(item["max_retries"]),
        },
      });
      this.#queue(to, evidence).readers.push(reader);
      const dead = string(item["dead_letter_queue"]);
      if (dead !== null) {
        const letters = this.#node(this.#identify("queue", dead), evidence);
        this.#queue(letters, evidence).deadLetter = true;
        this.#edge(to, "dead_letters_to", letters, evidence);
      }
    }

    const assets = table(inherited("assets"));
    if (Object.keys(assets).length > 0) {
      const site = platformPart("static_assets", self);
      const attributes = { notFound: string(assets["not_found_handling"]) };
      const to = this.#node(site, evidence, attributes, { parent: self });
      this.#edge(self, "serves", to, evidence, { via: string(assets["binding"]) });
    }

    for (const { hostname, via, zone } of this.#routes(config, own)) {
      const place = this.#identify("worker_route", hostname);
      const route = this.#node(place, evidence, { hostname }, { parent: self });
      this.#edge(route, "routes_to", self, evidence, { via });
      if (zone !== null) {
        const holder = this.#node(this.#identify("zone", zone.toLowerCase()), evidence);
        this.#edge(holder, "has_route", route, evidence);
      }
    }

    for (const [variable, value] of Object.entries(vars)) {
      const url = string(value);
      if (url === null || !/^https?:\/\//.test(url) || !URL.canParse(url)) continue;
      const targets = hosts.get(new URL(url).hostname) ?? [];
      const here = targets.filter((t) => t.here);
      const chosen = here.length > 0 ? here : targets;
      for (const { worker: target } of chosen) {
        if (target.key === self) continue;
        if (here.length === 0) {
          this.#node(target, evidence, {}, { state: "unknown", reason: "other_environment" });
        }
        const single = here.length === 1;
        this.#edge(self, "refers_to", target.key, evidence, {
          via: variable,
          ...(single
            ? {}
            : {
                state: "unknown" as const,
                reason: here.length === 0 ? "other_environment" : "ambiguous_reference",
              }),
        });
      }
    }
  }

  #queue(key: string, evidence: Evidence) {
    const known = this.#queues.get(key) ?? { evidence: [], readers: [], deadLetter: false };
    known.evidence.push(evidence);
    this.#queues.set(key, known);
    return known;
  }

  /** A Worker that is called but has no file here stays in the graph, and nothing is known of it. */
  #settleServices(): void {
    const declared = new Set(this.#nodes.map((n) => n.key));
    for (const node of this.#services) {
      if (declared.has(node.key)) continue;
      const known = node.state === "configured";
      this.#nodes.push(known ? { ...node, state: "unknown", reason: "not_declared" } : node);
    }
  }

  /** A queue takes one consumer Worker. None, or several, is something we cannot settle here. */
  #settleQueues(): void {
    for (const [key, { evidence, readers, deadLetter }] of this.#queues) {
      const first = evidence[0];
      if (first === undefined) continue;
      if (readers.length > 1) {
        for (const reader of readers) {
          reader.state = "unknown";
          reader.reason = "ambiguous_reference";
        }
        this.#issues.push({ code: "several_consumers", subjects: [key], evidence });
      }
      if (readers.length > 0) continue;
      const name = `unconfirmed-consumer.${key.split("/")[2] ?? ""}`;
      const kind = "worker" as const;
      const nobody: Identity = {
        key: localKey(kind, isLocalName(name) ? name : short(name)),
        kind,
        ref: null,
      };
      const code = deadLetter ? "dead_letter_unread" : "consumer_unconfirmed";
      const to = this.#node(nobody, first, {}, { state: "unknown", reason: code, parent: key });
      this.#edge(key, "consumed_by", to, first, { state: "unknown", reason: code });
      this.#issues.push({ code, subjects: [key], evidence });
    }
  }

  /** Files that are not Wrangler configuration. We look for two known patterns and infer little. */
  #other(file: SourceFile, found: SourceEvidence): void {
    const parts = file.path.split("/");
    const base = (parts.at(-1) ?? "").replace(/\.[a-z]+$/, "").toLowerCase();
    if (/^astro\.config$/.test(base) && file.text.includes("@astrojs/cloudflare")) {
      const app = this.#identify("application", (parts.at(-2) ?? "application").toLowerCase());
      const evidence = { ...found, declaredBy: app.key };
      const reason = "no_deployment_configuration";
      this.#node(app, evidence, { framework: "astro" }, { state: "unknown", reason });
      this.#issue(reason, [app.key], evidence);
    } else if (file.text.includes("/d1/database/")) {
      const job = this.#identify("job", base);
      const evidence = { ...found, declaredBy: job.key };
      const parent = this.#node(job, evidence);
      const reason = "identity_from_environment";
      const kind = "d1_database";
      const database: Identity = {
        key: localKey(kind, `unresolved.${short(base)}`),
        kind,
        ref: null,
      };
      const to = this.#node(database, evidence, {}, { state: "unknown", reason, parent });
      this.#edge(parent, "reads", to, evidence, { state: "unknown", reason });
      this.#issue(reason, [parent], evidence);
    }
  }
}
