import { canonicalize } from "@generatedart/contracts";
import {
  type Attribute,
  CUSTOM_DOMAIN,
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
  /** Whether a relation of a node was read to its end. Routes are read zone by zone. */
  complete: (key: string, facet: Facet | `routes ${string}`) => boolean;
  /** Fields of a node that this side could not read, or tools that gave no answer about it. */
  unread: (key: string) => readonly string[];
  /** Links this side has to something the caller may not see. */
  hidden: ReadonlySet<string>;
  /** Whether this side would list everything of a kind. */
  exhaustive: (kind: Node["kind"]) => boolean;
}
export type Facet = "bindings" | "consumers" | "domains";

const FACETS: Partial<Record<EdgeType, Facet>> = {
  uses: "bindings",
  produces_to: "bindings",
  calls_service: "bindings",
  consumed_by: "consumers",
  dead_letters_to: "consumers",
};
/** The provider has no answer about these, so their absence means nothing. */
const UNOBSERVABLE = ["static_assets", "application", "job", "worker_route"];

export const sideOf = (
  graph: Graph,
  origin: Origin,
  rest: Pick<Side, "complete" | "exhaustive" | "hidden" | "unread">,
): Side => ({
  nodes: new Map(graph.nodes.filter((n) => n.origin === origin).map((n) => [n.key, n])),
  edges: graph.edges.filter((e) => e.origin === origin),
  ...rest,
});

const settled = (x: { state: string }): boolean =>
  x.state === "configured" || x.state === "observed";

type Attributes = Record<string, Attribute>;
/**
 * Two settled sides, field by field. Only what both report can differ. What one side reports and
 * the other does not was not compared, so the two do not match either. A repository is different:
 * what it leaves out, it does not ask for.
 */
function judge(
  baseline: Pick<Node, "attributes" | "origin">,
  current: Pick<Node, "attributes">,
  unread: readonly string[] = [],
): [Verdict, string | null, Difference["fields"]] {
  const differ: Difference["fields"] = [];
  const open: Difference["fields"] = [];
  const old: Attributes = baseline.attributes;
  const now: Attributes = current.attributes;
  for (const field of new Set([...Object.keys(old), ...Object.keys(now), ...unread])) {
    const before = old[field] ?? null;
    const after = now[field] ?? null;
    const lost = unread.includes(field);
    if (baseline.origin === "source") {
      const empty = Array.isArray(before) && before.length === 0;
      // The repository sets nothing here. An empty list still differs from what could not be read.
      if (before === null || (empty && after === null && !lost)) continue;
    }
    const item = { field, baseline: before, current: after };
    // What was read and differs is different, even where some of it is hidden.
    const known = before !== null && after !== null;
    if (known && canonicalize(before) !== canonicalize(after)) differ.push(item);
    else if (lost || (before === null) !== (after === null)) open.push(item);
  }
  if (differ.length > 0) return ["mismatch", null, differ];
  return open.length > 0 ? ["unknown", "not_compared", open] : ["match", null, []];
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
  const unread = [...sides.baseline.unread(key), ...sides.current.unread(key)];
  return say(...judge(baseline, current, unread));
}

/**
 * Whether `other` read the place where it would have this edge. Null when it has no such place. A
 * route is looked for in its zone, so nobody can say that it is missing while its zone is unknown.
 */
function wasRead(edge: Edge, holder: Side, other: Side): boolean | null {
  if (edge.type === "routes_to") {
    if (edge.via === CUSTOM_DOMAIN) return other.complete(edge.to, "domains");
    const zones = holder.edges.filter((e) => e.type === "has_route" && e.to === edge.from);
    return zones.length > 0 && zones.every((z) => other.complete(edge.to, `routes ${z.from}`));
  }
  const facet = FACETS[edge.type];
  return facet === undefined ? null : other.complete(edge.from, facet);
}
/** Bindings are compared by name, whatever they point at. Other edges by both ends. */
export function identity(edge: Edge): string {
  if (FACETS[edge.type] === "bindings") return `${edge.from} binding ${edge.via ?? "?"}`;
  const link = `${edge.from} ${edge.type} ${edge.to}`;
  return edge.type === "routes_to" ? `${link} by ${edge.via ?? "?"}` : link;
}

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
  if (baseline !== undefined && !settled(baseline)) return say("unknown", baseline.reason);
  if (baseline !== undefined && current !== undefined) {
    if (baseline.to !== current.to || baseline.type !== current.type) {
      // A granted target was configured, and what is there is certainly something else.
      const other = settled(current) || current.reason === "not_granted";
      const known = sides.baseline.nodes.get(baseline.to)?.ref != null;
      return other && known ? say("mismatch", "another_target") : say("unknown", current.reason);
    }
    if (!settled(current)) return say("unknown", current.reason);
    // Every limit of a link has a value at the provider, so an answer without it is not whole.
    const limits = Object.entries(current.attributes).filter(([, value]) => value === null);
    return say(
      ...judge(
        baseline,
        current,
        limits.map(([field]) => field),
      ),
    );
  }
  if (baseline !== undefined) {
    const read = wasRead(baseline, sides.baseline, sides.current);
    if (read !== true) return say("unknown", read === null ? "not_observable" : "not_read");
    const hidden = sides.baseline.nodes.get(baseline.to)?.ref == null;
    // A consumer or dead letter queue that is not granted would have been left out by the adapter.
    const named = FACETS[baseline.type] === "bindings" || baseline.type === "routes_to";
    return hidden && !named ? say("unknown", "not_granted") : say("missing", null);
  }
  if (current !== undefined && !settled(current)) return say("unknown", current.reason);
  if (sides.baseline.hidden.has(subject)) return say("unknown", "not_granted");
  const read = current === undefined ? null : wasRead(current, sides.current, sides.baseline);
  if (read === null) return say("unknown", "not_observable");
  return read ? say("orphaned", null) : say("unknown", "baseline_incomplete");
}

/** Compares two sides and never fills one from the other. */
export function compareSides(baseline: Side, current: Side): Difference[] {
  const sides = { baseline, current };
  const keys = new Set([...baseline.nodes.keys(), ...current.nodes.keys()]);
  const nodes = [...keys].map((key) =>
    nodeVerdict(key, baseline.nodes.get(key), current.nodes.get(key), sides),
  );
  const index = (edges: readonly Edge[]) => {
    const groups = new Map<string, Edge[]>();
    for (const edge of edges) {
      const key = identity(edge);
      const known = groups.get(key);
      if (known === undefined) groups.set(key, [edge]);
      else known.push(edge);
    }
    return groups;
  };
  const [before, after] = [index(baseline.edges), index(current.edges)];
  const edges = [...new Set([...before.keys(), ...after.keys()])].map((id): Difference => {
    const left = before.get(id) ?? [];
    const right = after.get(id) ?? [];
    if (left.length > 1 || right.length > 1)
      return {
        subject: id,
        verdict: "unknown",
        reason: "conflicting_relationships",
        fields: [],
        evidence: [...left, ...right].flatMap((edge) => edge.evidence),
      };
    return edgeVerdict(id, left[0], right[0], sides);
  });
  return [...nodes, ...edges].sort((a, b) => (a.subject < b.subject ? -1 : 1));
}
