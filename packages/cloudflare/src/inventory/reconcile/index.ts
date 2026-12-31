import { structuredDigest } from "@generatedart/contracts";
import {
  ConnectorError,
  type Context,
  type OperationDescriptor,
  RESOURCE_KINDS,
  requireContext,
  type Schema,
} from "../../index.ts";
import {
  ALIAS,
  buildGraph,
  defineTool,
  given,
  type Graph,
  GRAPH_PROPERTIES,
  type GraphPage,
  type GraphQuery,
  type InventoryHost,
  type Issue,
  type Node,
  type Edge,
  type Parts,
  LOCAL_KINDS,
  localRead,
  queryGraph,
  reference,
  type Session,
  visible,
  optional,
} from "../graph/index.ts";
import { collect, type Observation } from "./collect.ts";
import {
  compareSides,
  type Difference,
  identity,
  type Side,
  sideOf,
  type Verdict,
} from "./compare.ts";

export * from "./collect.ts";
export * from "./compare.ts";

export const INVENTORY_OPERATIONS = {
  list: localRead("inventory.resources.list"),
  search: localRead("inventory.resources.search"),
  details: localRead("inventory.resources.get"),
  compare: localRead("inventory.resources.compare"),
} satisfies Record<string, OperationDescriptor>;

/** The configured part must come from the same project. Observations are added by `refresh`. */
export interface InventoryOptions {
  projectKey: string;
  environment: Context["environment"];
  configured: Parts;
  maxAgeMs?: number;
}
/** What a Wrangler file has to name before a Worker can use it. Zones or DNS it never lists. */
const DECLARED: Node["kind"][] = [
  ...(["worker", "d1_database", "kv_namespace", "r2_bucket", "queue", "browser"] as const),
  ...(["workers_ai", "durable_object_namespace", "vectorize_index", "workflow"] as const),
];
const MAX_BASELINES = 20;
/** Differences one answer lists. The counts always cover all of them. */
export const MAX_DIFFERENCES = 200;

/** `order` counts refreshes by when they began. */
type Ordered = Observation & { readonly order: number };

/**
 * What a repository intends and what the provider reported, side by side. Observations belong to
 * the caller and grant revision they were made for, and nobody else ever sees them.
 */
export class Inventory {
  readonly #options: Required<InventoryOptions>;
  /** By caller and grant revision, oldest first. */
  readonly #observations = new Map<string, Map<string, Ordered>>();
  #refreshes = 0;

  constructor(options: InventoryOptions) {
    this.#options = {
      maxAgeMs: 900_000,
      ...options,
      configured: structuredClone(options.configured),
    };
  }

  static #owner(context: Context): string {
    return JSON.stringify([context.projectKey, context.principalId, context.environment]);
  }

  /** Asks all adapters and returns the digest that names this snapshot as a baseline. */
  async refresh(host: InventoryHost, context: Context): Promise<string> {
    requireContext(context);
    this.#check(context);
    // Two refreshes can overlap. The one that began last has the newest answers.
    const order = ++this.#refreshes;
    const observation = { ...(await collect(host, context)), order };
    const accounts = host.directory.granted(context, "account", null);
    if (
      accounts.length === 0 ||
      accounts.some(
        (ref) => host.directory.resolve(context, ref)?.grantRevision !== observation.grantRevision,
      )
    )
      throw new ConnectorError("policy_denied", "the grant changed before saving inventory");
    const digest = this.#digest(observation);
    const owner = Inventory.#owner(context);
    const known = this.#observations.get(owner) ?? new Map<string, Ordered>();
    const same = known.get(digest);
    const newest = same !== undefined && same.order > order ? same : observation;
    const kept = [...known]
      // An older grant may have covered more. What was seen under it is gone.
      .filter(([key, old]) => old.grantRevision === observation.grantRevision && key !== digest);
    const all: [string, Ordered][] = [...kept, [digest, newest]];
    all.sort(([, a], [, b]) => a.order - b.order);
    this.#observations.set(owner, new Map(all.slice(-MAX_BASELINES)));
    return digest;
  }

  #check(context: Context): void {
    const { projectKey, environment } = this.#options;
    if (context.projectKey !== projectKey || context.environment !== environment) {
      throw new ConnectorError("policy_denied", "this inventory belongs to another project");
    }
  }

  #graph(parts: Parts[], now: number): Graph {
    const { environment, maxAgeMs } = this.#options;
    const joined = {
      nodes: parts.flatMap((p) => p.nodes),
      edges: parts.flatMap((p) => p.edges),
      issues: parts.flatMap((p) => p.issues),
    };
    return buildGraph(joined, { environment, now, maxAgeMs });
  }

  #digest(observation: Observation): string {
    return structuredDigest("cloudflare/inventory/v1", {
      graph: this.#graph([observation.parts], observation.takenAt).digest,
      missing: observation.missing,
      complete: [...observation.complete].sort(),
      unread: [...observation.unread].sort(),
    });
  }

  #mine(session: Session): Map<string, Observation> {
    this.#check(session.context);
    const all =
      this.#observations.get(Inventory.#owner(session.context)) ?? new Map<string, never>();
    return new Map([...all].filter(([, o]) => o.grantRevision === session.revision));
  }

  /** Both sides in one graph, and a note about everything that is not in it. */
  graph(session: Session): { graph: Graph; current: Observation | null } {
    const current = [...this.#mine(session).values()].at(-1) ?? null;
    if (current === null) session.miss("provider", "not read under the current grant");
    for (const part of current?.missing ?? []) session.miss(part, "not read");
    const parts = [this.#options.configured, ...(current === null ? [] : [current.parts])];
    return { graph: this.#graph(parts, session.host.clock.now()), current };
  }

  /** The configured side, or an earlier observation by its digest, next to the newest one. */
  sides(session: Session, baselineRef: string) {
    const { graph, current } = this.graph(session);
    const shown = visible(graph, session.host.directory, session.context);
    const observed = (g: Graph, o: Observation | null): Side =>
      sideOf(g, "provider", {
        complete: (key, facet) => o?.complete.has(`${key}#${facet}`) ?? false,
        exhaustive: () => o !== null && o.missing.length === 0,
        unread: (key) =>
          [...(o?.unread ?? [])]
            .filter((part) => part.startsWith(`${key}#`))
            .map((part) => part.slice(key.length + 1)),
        hidden: new Set(),
      });
    /** What was absent a while ago says no more about now than what was present. */
    const now = (): Side => {
      const side = observed(shown, current);
      const age = session.host.clock.now() - (current?.takenAt ?? 0);
      if (age >= 0 && age <= this.#options.maxAgeMs) return side;
      const old = [...side.nodes].map(([key, n]): [string, Node] => [
        key,
        n.reason === "not_listed" ? { ...n, reason: "stale" } : n,
      ]);
      return { ...side, nodes: new Map(old), complete: () => false, exhaustive: () => false };
    };
    if (baselineRef === "source") {
      const whole = this.#options.configured.issues.every((i) => i.subjects.length > 0);
      const settled = new Set(
        shown.nodes
          .filter((n) => n.origin === "source" && n.state === "configured")
          .map((n) => n.key),
      );
      const sourceLinks = (g: Graph) => g.edges.filter((e) => e.origin === "source").map(identity);
      const seen = new Set(sourceLinks(shown));
      const baseline = sideOf(shown, "source", {
        complete: (key) => whole && settled.has(key),
        unread: () => [],
        exhaustive: (kind) => whole && DECLARED.includes(kind),
        hidden: new Set(sourceLinks(graph).filter((id) => !seen.has(id))),
      });
      return { graph, baseline, current: now() };
    }
    const earlier = this.#mine(session).get(baselineRef);
    // The same answer for a snapshot that never was and one that belongs to somebody else.
    if (earlier === undefined) throw new ConnectorError("stale_state", "no such baseline");
    const before = this.#graph([earlier.parts], earlier.takenAt);
    const past = visible(before, session.host.directory, session.context);
    return { graph, baseline: observed(past, earlier), current: now() };
  }
}

const attribute: Schema = {
  anyOf: [
    { type: ["string", "number", "boolean", "null"], maxLength: 512 },
    { type: "array", items: { type: "string", maxLength: 512 }, maxItems: 500 },
  ],
};
const plain = { type: "string", maxLength: 400 };
const plainOrNull = { type: ["string", "null"], maxLength: 400 };
const closed = (properties: Record<string, Schema>): Schema => ({
  type: "object",
  additionalProperties: false,
  required: Object.keys(properties),
  properties,
});
const evidence: Schema = {
  type: "array",
  maxItems: 200,
  items: {
    oneOf: [
      closed({
        origin: { const: "source" },
        evidenceClass: { enum: ["synthetic", "observed"] },
        repository: plain,
        revision: { type: "string", pattern: "^[0-9a-f]{40}$" },
        path: plain,
        content: plain,
        declaredBy: plainOrNull,
      }),
      closed({
        origin: { const: "provider" },
        evidenceClass: { enum: ["synthetic", "observed"] },
        tool: plain,
        grantRevision: plain,
        requestId: plainOrNull,
      }),
    ],
  },
};
const attributes: Schema = { type: "object", additionalProperties: attribute };
const state = { enum: ["configured", "observed", "unavailable", "unknown"] };
const origin = { enum: ["source", "provider"] };
const kind = { enum: [...RESOURCE_KINDS, ...LOCAL_KINDS] };
const node = closed({
  ...{ key: plain, kind, ref: optional(reference).schema, origin, state, reason: plainOrNull },
  ...{ parent: plainOrNull, attributes, evidence, observedAt: plainOrNull },
});
const edge = closed({
  ...{ from: plain, to: plain, type: plain, via: plainOrNull, origin, state },
  ...{ reason: plainOrNull, attributes, evidence },
});
const issue = closed({ code: plain, subjects: { type: "array", items: plain }, evidence });
const list = (items: Schema): Schema => ({ type: "array", items, maxItems: 5000 });
const page = given<GraphPage>(
  closed({ nodes: list(node), edges: list(edge), issues: list(issue) }),
);
const VERDICTS = ["match", "mismatch", "missing", "orphaned", "unknown"] as const;
const count = { type: "integer", minimum: 0 };

export interface Details {
  /** One for each side that knows it. */
  nodes: Node[];
  edges: Edge[];
  issues: Issue[];
}
export interface Comparison {
  counts: Record<Verdict, number>;
  /** Everything that does not match. */
  differences: Difference[];
}

/** The four tools over one inventory. None of them sends a request. */
export function inventoryTools(inventory: Inventory) {
  /** Policy first, so that a refused caller does not even learn whether anything was read. */
  const open = async (session: Session, operation: OperationDescriptor) => {
    await session.allow(operation, null);
    return inventory.graph(session);
  };
  const { limit, cursor, kinds, scopeAlias, filter, query } = GRAPH_PROPERTIES;

  const listResources = defineTool<Omit<GraphQuery, "query">, GraphPage>({
    name: "list_resources",
    description: "Lists what the project has in Cloudflare: configured, observed, or unknown.",
    operations: [INVENTORY_OPERATIONS.list.id],
    properties: { kinds, scopeAlias, filter, limit, cursor },
    output: page,
    run: async (session, asked) => {
      const { graph } = await open(session, INVENTORY_OPERATIONS.list);
      return queryGraph(session, INVENTORY_OPERATIONS.list, graph, asked);
    },
  });

  const searchResources = defineTool<GraphQuery & { query: string }, GraphPage>({
    name: "search_resources",
    description: "Finds resources by text in their name, kind, state, attributes or relations.",
    operations: [INVENTORY_OPERATIONS.search.id],
    properties: { query, kinds, limit, cursor },
    required: ["query"],
    output: page,
    run: async (session, asked) => {
      const { graph } = await open(session, INVENTORY_OPERATIONS.search);
      return queryGraph(session, INVENTORY_OPERATIONS.search, graph, asked);
    },
  });

  const getResourceDetails = defineTool<
    { resourceAlias: string; kind?: Node["kind"]; includeEdges?: boolean },
    Details
  >({
    name: "get_resource_details",
    description: "Shows one resource as configured and as observed, with its relations.",
    operations: [INVENTORY_OPERATIONS.details.id],
    properties: { resourceAlias: ALIAS, kind, includeEdges: { type: "boolean" } },
    required: ["resourceAlias"],
    output: given(closed({ nodes: list(node), edges: list(edge), issues: list(issue) })),
    run: async (session, asked) => {
      const { graph } = await open(session, INVENTORY_OPERATIONS.details);
      await session.local(INVENTORY_OPERATIONS.details, graph.evidenceClass);
      const mine = visible(graph, session.host.directory, session.context);
      const nodes = mine.nodes.filter(
        (n) =>
          n.ref?.alias === asked.resourceAlias &&
          (asked.kind === undefined || n.kind === asked.kind),
      );
      const [first] = nodes;
      if (first === undefined) throw new ConnectorError("policy_denied", "target is not granted");
      const { key } = first;
      if (nodes.some((n) => n.key !== key)) {
        throw new ConnectorError("invalid_request", "/kind: several resources have this alias");
      }
      return {
        data: {
          nodes,
          edges:
            asked.includeEdges === false
              ? []
              : mine.edges.filter((e) => e.from === key || e.to === key),
          issues: mine.issues.filter((i) => i.subjects.includes(key)),
        },
        items: nodes.length,
      };
    },
  });

  const compareInventory = defineTool<{ baselineRef: string }, Comparison>({
    name: "compare_inventory",
    description:
      'Compares the newest observation with the repository ("source") or with an earlier observation.',
    operations: [INVENTORY_OPERATIONS.compare.id],
    properties: { baselineRef: { type: "string", pattern: "^(source|sha256:[0-9a-f]{64})$" } },
    required: ["baselineRef"],
    output: given(
      closed({
        counts: closed(Object.fromEntries(VERDICTS.map((v) => [v, count]))),
        differences: list(
          closed({
            ...{ subject: plain, verdict: { enum: [...VERDICTS] }, reason: plainOrNull, evidence },
            fields: list(closed({ field: plain, baseline: attribute, current: attribute })),
          }),
        ),
      }),
    ),
    run: async (session, { baselineRef }) => {
      await session.allow(INVENTORY_OPERATIONS.compare, null);
      const { graph, baseline, current } = inventory.sides(session, baselineRef);
      await session.local(INVENTORY_OPERATIONS.compare, graph.evidenceClass);
      if (baselineRef === "source") {
        for (const { code } of graph.issues.filter((i) => i.subjects.length === 0)) {
          if (!session.isMissing("source files", code)) session.miss("source files", code);
        }
      }
      const all = compareSides(baseline, current);
      const counts = Object.fromEntries(
        VERDICTS.map((v) => [v, all.filter((d) => d.verdict === v).length]),
      ) as Record<Verdict, number>;
      const rank = (d: Difference) => (d.verdict === "unknown" ? 1 : 0);
      const differences = all
        .filter((d) => d.verdict !== "match")
        .toSorted((a, b) => rank(a) - rank(b));
      if (differences.length > MAX_DIFFERENCES) {
        session.miss("differences", `only the first ${MAX_DIFFERENCES} are listed`);
      }
      return {
        data: { counts, differences: differences.slice(0, MAX_DIFFERENCES) },
        items: differences.length,
      };
    },
  });

  return { listResources, searchResources, getResourceDetails, compareInventory };
}
