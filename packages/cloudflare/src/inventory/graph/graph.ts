import { canonicalize, structuredDigest } from "@generatedart/contracts";
import type { Environment, ResourceKind, ResourceRef } from "../../index.ts";

/** Things a repository has that no grant lists, because the provider has no such resource. */
export const LOCAL_KINDS = [
  "static_assets",
  "application",
  "job",
  "browser",
  "workers_ai",
] as const;
export type NodeKind = ResourceKind | (typeof LOCAL_KINDS)[number];
export type EvidenceClass = "synthetic" | "observed";

/**
 * - `configured`: a repository at one commit says so. It says nothing about what is running.
 * - `observed`: the provider said so, recently enough.
 * - `unavailable`: we asked, or would have to ask, and could not get an answer.
 * - `unknown`: something is there or should be, and the evidence does not settle what.
 */
export type State = "configured" | "observed" | "unavailable" | "unknown";
export type Origin = "source" | "provider";

export type Evidence =
  | {
      origin: "source";
      evidenceClass: EvidenceClass;
      repository: string;
      revision: string;
      path: string;
      content: string;
      /** The Worker, application or job whose file this is. Hidden when that is hidden. */
      declaredBy: string | null;
    }
  | {
      origin: "provider";
      evidenceClass: EvidenceClass;
      /** The tool that asked, and the grant it asked under. */
      tool: string;
      grantRevision: string;
      requestId: string | null;
    };

export type Attribute = string | number | boolean | null | string[];
export type EdgeType =
  | "uses"
  | "produces_to"
  | "consumed_by"
  | "dead_letters_to"
  | "routes_to"
  | "has_route"
  | "serves"
  | "calls_service"
  | "refers_to"
  | "reads";

export interface Node {
  key: string;
  kind: NodeKind;
  /** Null when no grant names it. Such a node is shown only through its `parent`. */
  ref: ResourceRef | null;
  origin: Origin;
  state: State;
  /** Why the state is not `configured` or `observed`. */
  reason: string | null;
  /** What it belongs to, for something without a reference, such as an unconfirmed consumer. */
  parent: string | null;
  attributes: Record<string, Attribute>;
  evidence: Evidence[];
  observedAt: string | null;
}

export interface Edge {
  from: string;
  to: string;
  type: EdgeType;
  /** The binding, variable or route pattern that makes the link, or `custom_domain`. */
  via: string | null;
  origin: Origin;
  state: State;
  reason: string | null;
  attributes: Record<string, Attribute>;
  evidence: Evidence[];
}

export interface Issue {
  code: string;
  subjects: string[];
  evidence: Evidence[];
}

export interface Parts {
  nodes: Node[];
  edges: Edge[];
  issues: Issue[];
}

export interface Graph extends Parts {
  environment: Environment;
  /** Synthetic when any part is. */
  evidenceClass: EvidenceClass;
  /** Names the content. Times and request IDs are left out, so equal facts give equal digests. */
  digest: string;
}

const NAME = /^[a-z0-9][a-z0-9._-]{0,95}$/;
export const isLocalName = (value: unknown): value is string =>
  typeof value === "string" && NAME.test(value) && !value.includes("..");

/** Scope, kind and alias. `~` can start no alias, so a local name cannot pass for a granted one. */
export const keyOf = ({ kind, alias, scopeAlias }: Omit<ResourceRef, "environment">): string =>
  `${scopeAlias}/${kind}/${alias}`;
export const localKey = (kind: NodeKind, name: string): string => `~/${kind}/${name}`;
const settled = (state: State): boolean => state === "configured" || state === "observed";
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function mergeEvidence(...lists: Evidence[][]): Evidence[] {
  return [...new Map(lists.flat().map((e) => [canonicalize(e), e])).entries()]
    .sort(([a], [b]) => byText(a, b))
    .map(([, e]) => e);
}

export interface GraphOptions {
  environment: Environment;
  now: number;
  /** Older observations are not trusted. */
  maxAgeMs: number;
}

/**
 * Joins what several sources and adapters reported. It never picks a winner: two reports of one
 * resource that differ leave it `unknown`, and an edge is only as certain as both of its ends.
 */
export function buildGraph(parts: Parts, options: GraphOptions): Graph {
  const issues = [...parts.issues];
  const nodes = new Map<string, Node>();
  for (const given of parts.nodes) {
    const { key, ref, kind } = given;
    const [scope, , name] = key.split("/");
    if (
      ref === null
        ? !isLocalName(name) || scope !== "~" || key !== localKey(kind, name)
        : key !== keyOf(ref) || kind !== ref.kind || ref.environment !== options.environment
    ) {
      throw new TypeError("a node has the wrong key or belongs to another environment");
    }
    if (
      (given.state === "configured" && given.origin !== "source") ||
      (given.state === "observed" && given.origin !== "provider") ||
      (settled(given.state) && given.evidence.length === 0) ||
      given.evidence.some((e) => e.origin !== given.origin)
    ) {
      throw new TypeError("a node claims a state that its evidence does not support");
    }
    const node = { ...given };
    if (node.state === "observed") {
      const age = options.now - Date.parse(node.observedAt ?? "");
      // A time in the future, or none at all, is not evidence of freshness.
      if (!(age >= 0 && age <= options.maxAgeMs)) {
        node.state = "unknown";
        node.reason = "stale";
        issues.push({ code: "stale_observation", subjects: [key], evidence: node.evidence });
      }
    }
    const id = `${node.origin} ${key}`;
    const known = nodes.get(id);
    if (known === undefined) {
      nodes.set(id, node);
      continue;
    }
    const evidence = mergeEvidence(known.evidence, node.evidence);
    const same = (n: Node) => canonicalize({ ...n, evidence: [], observedAt: null });
    if (same(known) === same(node)) {
      nodes.set(id, { ...known, evidence });
    } else if (known.reason !== "conflicting_reports") {
      nodes.set(id, { ...known, state: "unknown", reason: "conflicting_reports", evidence });
      issues.push({ code: "conflicting_reports", subjects: [key], evidence });
    } else {
      nodes.set(id, { ...known, evidence });
    }
  }

  const edges = new Map<string, Edge>();
  for (const given of parts.edges) {
    const ends = [given.from, given.to].map((end) => nodes.get(`${given.origin} ${end}`));
    if (ends.some((end) => end === undefined)) {
      issues.push({
        code: "dangling_reference",
        subjects: [given.from, given.to],
        evidence: given.evidence,
      });
      continue;
    }
    const edge = { ...given };
    if (settled(edge.state) && ends.some((end) => end === undefined || !settled(end.state))) {
      edge.state = "unknown";
      edge.reason = "unsettled_end";
    }
    const id = canonicalize([edge.origin, edge.from, edge.type, edge.to, edge.via]);
    const known = edges.get(id);
    if (known === undefined) {
      edges.set(id, edge);
      continue;
    }
    const evidence = mergeEvidence(known.evidence, edge.evidence);
    const agree =
      canonicalize([known.attributes, known.state]) === canonicalize([edge.attributes, edge.state]);
    edges.set(
      id,
      agree
        ? { ...known, evidence }
        : { ...known, state: "unknown", reason: "conflicting_reports", evidence },
    );
  }

  const sorted = {
    nodes: [...nodes.entries()].sort(([a], [b]) => byText(a, b)).map(([, n]) => n),
    edges: [...edges.entries()].sort(([a], [b]) => byText(a, b)).map(([, e]) => e),
    issues: [...new Map(issues.map((i) => [canonicalize(i), i])).entries()]
      .sort(([a], [b]) => byText(a, b))
      .map(([, i]) => i),
  };
  const every = [...sorted.nodes, ...sorted.edges, ...sorted.issues].flatMap((x) => x.evidence);
  const evidenceClass =
    every.length > 0 && every.every((e) => e.evidenceClass === "observed")
      ? "observed"
      : "synthetic";
  const timeless = <T extends { evidence: Evidence[] }>(item: T) => ({
    ...item,
    evidence: item.evidence.map((e) => (e.origin === "source" ? e : { ...e, requestId: null })),
  });
  const content = {
    environment: options.environment,
    nodes: sorted.nodes.map((node) => ({ ...timeless(node), observedAt: null })),
    edges: sorted.edges.map(timeless),
    issues: sorted.issues.map(timeless),
  };
  return {
    environment: options.environment,
    evidenceClass,
    ...sorted,
    digest: structuredDigest("cloudflare/graph/v1", content),
  };
}

/**
 * The shortest chain of settled edges from one resource to another, or null. Edges that are
 * `unknown` or `unavailable` are not followed. Loops are fine.
 */
export function findPath(graph: Graph, from: string, to: string): string[] | null {
  const cameFrom = new Map<string, string | null>([[from, null]]);
  // Grows while it is walked.
  const queue = [from];
  for (const here of queue) {
    if (here === to) {
      const path: string[] = [];
      for (let at: string | null = here; at !== null; at = cameFrom.get(at) ?? null) path.push(at);
      return path.reverse();
    }
    for (const edge of graph.edges) {
      if (edge.from === here && settled(edge.state) && !cameFrom.has(edge.to)) {
        cameFrom.set(edge.to, here);
        queue.push(edge.to);
      }
    }
  }
  return null;
}
