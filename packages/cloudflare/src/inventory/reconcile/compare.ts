import { canonicalize } from "@generatedart/contracts";
import {
  type Attribute,
  type Edge,
  type EdgeType,
  type Evidence,
  type Graph,
  type Node,
  type Origin,
} from "../graph/index.ts";

/**
 * - `match`: both sides are settled and agree on everything both report.
 * - `mismatch`: both sides are settled and differ.
 * - `missing`: only the baseline has it, and the current side was read completely there.
 * - `orphaned`: only the current side has it, and the baseline is complete.
 * - `unknown`: the evidence does not decide.
 */
export type Verdict = "match" | "mismatch" | "missing" | "orphaned" | "unknown";

export interface Difference {
  subject: string;
  verdict: Verdict;
  reason: string | null;
  fields: { field: string; baseline: Attribute; current: Attribute }[];
  evidence: Evidence[];
}

/** One side of a comparison: the nodes and edges of one origin in one graph. */
export interface Side {
  nodes: ReadonlyMap<string, Node>;
  edges: readonly Edge[];
  /** Whether a relation of a node was read to its end. */
  complete: (key: string, facet: Facet) => boolean;
  /** Whether this side would list everything of a kind. */
  exhaustive: (kind: Node["kind"]) => boolean;
}
export type Facet = "bindings" | "consumers" | "routes";

const FACETS: Partial<Record<EdgeType, Facet>> = {
  uses: "bindings",
  produces_to: "bindings",
  calls_service: "bindings",
  consumed_by: "consumers",
  dead_letters_to: "consumers",
  routes_to: "routes",
  has_route: "routes",
};
/** The provider has no answer about these, so their absence means nothing. */
const UNOBSERVABLE = ["static_assets", "application", "job", "worker_route"];

export const sideOf = (
  graph: Graph,
  origin: Origin,
  rest: Pick<Side, "complete" | "exhaustive">,
): Side => ({
  nodes: new Map(graph.nodes.filter((n) => n.origin === origin).map((n) => [n.key, n])),
  edges: graph.edges.filter((e) => e.origin === origin),
  ...rest,
});

const settled = (x: { state: string }): boolean =>
  x.state === "configured" || x.state === "observed";

type Attributes = Record<string, Attribute>;
/** Only what both report can differ. A null is a value nobody reported. */
function changes(baseline: Attributes, current: Attributes): Difference["fields"] {
  return Object.keys(baseline)
    .filter((k) => Object.hasOwn(current, k) && baseline[k] != null && current[k] != null)
    .filter((k) => canonicalize(baseline[k]) !== canonicalize(current[k]))
    .map((field) => ({
      field,
      baseline: baseline[field] ?? null,
      current: current[field] ?? null,
    }));
}

function nodeVerdict(
  key: string,
  baseline: Node | undefined,
  current: Node | undefined,
  sides: { baseline: Side; current: Side },
): Difference {
  const evidence = [...(baseline?.evidence ?? []), ...(current?.evidence ?? [])];
  const say = (verdict: Verdict, reason: string | null, fields: Difference["fields"] = []) => ({
    ...{ subject: key, verdict, reason, fields, evidence },
  });
  const node = baseline ?? current;
  if (baseline !== undefined && !settled(baseline)) return say("unknown", baseline.reason);
  if (current?.reason === "not_listed") {
    return baseline === undefined ? say("unknown", "not_listed") : say("missing", null);
  }
  if (current !== undefined && !settled(current)) return say("unknown", current.reason);
  if (node === undefined || (UNOBSERVABLE.includes(node.kind) && !(baseline && current))) {
    return say("unknown", "not_observable");
  }
  if (baseline === undefined) {
    return sides.baseline.exhaustive(node.kind)
      ? say("orphaned", null)
      : say("unknown", "baseline_incomplete");
  }
  if (current === undefined) return say("unknown", node.ref === null ? "not_granted" : "not_read");
  const fields = changes(baseline.attributes, current.attributes);
  return fields.length > 0 ? say("mismatch", null, fields) : say("match", null);
}

/** Which relation of which node an edge belongs to, for asking whether that was read. */
const facetOf = (edge: Edge): [string, Facet] | null => {
  const facet = FACETS[edge.type];
  if (facet === undefined || edge.type === "has_route") return null;
  return [edge.type === "routes_to" ? edge.to : edge.from, facet];
};
/** Bindings are compared by name, whatever they point at. Other edges by both ends. */
const identity = (edge: Edge): string =>
  FACETS[edge.type] === "bindings"
    ? `${edge.from} binding ${edge.via ?? "?"}`
    : `${edge.from} ${edge.type} ${edge.to}`;

function edgeVerdict(
  subject: string,
  baseline: Edge | undefined,
  current: Edge | undefined,
  sides: { baseline: Side; current: Side },
): Difference {
  const evidence = [...(baseline?.evidence ?? []), ...(current?.evidence ?? [])];
  const say = (verdict: Verdict, reason: string | null, fields: Difference["fields"] = []) => ({
    ...{ subject, verdict, reason, fields, evidence },
  });
  const edge = baseline ?? current;
  const place = edge === undefined ? null : facetOf(edge);
  if (baseline !== undefined && !settled(baseline)) return say("unknown", baseline.reason);
  if (baseline !== undefined && current !== undefined) {
    if (baseline.to !== current.to || baseline.type !== current.type) {
      // A granted target was configured, and what is there is certainly something else.
      const other = settled(current) || current.reason === "not_granted";
      const known = sides.baseline.nodes.get(baseline.to)?.ref != null;
      return other && known ? say("mismatch", "another_target") : say("unknown", current.reason);
    }
    if (!settled(current)) return say("unknown", current.reason);
    const fields = changes(baseline.attributes, current.attributes);
    return fields.length > 0 ? say("mismatch", null, fields) : say("match", null);
  }
  if (place === null) return say("unknown", "not_observable");
  if (baseline !== undefined) {
    if (!sides.current.complete(...place)) return say("unknown", "not_read");
    const hidden = sides.baseline.nodes.get(baseline.to)?.ref == null;
    // A consumer or dead letter queue that is not granted would have been left out by the adapter.
    const named = FACETS[baseline.type] === "bindings" || baseline.type === "routes_to";
    return hidden && !named ? say("unknown", "not_granted") : say("missing", null);
  }
  if (current !== undefined && !settled(current)) return say("unknown", current.reason);
  return sides.baseline.complete(...place)
    ? say("orphaned", null)
    : say("unknown", "baseline_incomplete");
}

/** Compares two sides and never fills one from the other. */
export function compareSides(baseline: Side, current: Side): Difference[] {
  const sides = { baseline, current };
  const keys = new Set([...baseline.nodes.keys(), ...current.nodes.keys()]);
  const nodes = [...keys].map((key) =>
    nodeVerdict(key, baseline.nodes.get(key), current.nodes.get(key), sides),
  );
  const index = (edges: readonly Edge[]) => new Map(edges.map((e) => [identity(e), e]));
  const [before, after] = [index(baseline.edges), index(current.edges)];
  const edges = [...new Set([...before.keys(), ...after.keys()])].map((id) =>
    edgeVerdict(id, before.get(id), after.get(id), sides),
  );
  return [...nodes, ...edges].sort((a, b) => (a.subject < b.subject ? -1 : 1));
}
