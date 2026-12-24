import {
  ConnectorError,
  type Context,
  type OperationDescriptor,
  RESOURCE_KINDS,
  type Schema,
} from "../../index.ts";
import {
  ALIAS,
  type Answer,
  DEFAULT_LIMIT,
  type InventoryDirectory,
  LIST_PROPERTIES,
  type Session,
} from "./adapter.ts";
import type { Edge, Evidence, Graph, Issue, Node } from "./graph.ts";
import { LOCAL_KINDS } from "./graph.ts";

export interface GraphQuery {
  kinds?: Node["kind"][];
  scopeAlias?: string;
  /** Part of a name. */
  filter?: string;
  /** Looked for in names, kinds, reasons, relations and attribute text. Never a pattern. */
  query?: string;
  limit?: number;
  cursor?: string;
}

export const GRAPH_PROPERTIES = {
  ...LIST_PROPERTIES,
  kinds: {
    type: "array",
    items: { enum: [...RESOURCE_KINDS, ...LOCAL_KINDS] },
    minItems: 1,
    maxItems: RESOURCE_KINDS.length + LOCAL_KINDS.length,
    uniqueItems: true,
  },
  scopeAlias: ALIAS,
  query: { type: "string", minLength: 1, maxLength: 64 },
} as const satisfies Record<string, Schema>;

/**
 * The part of a graph that this caller's grant covers. What it leaves out is not counted or hinted
 * at, so an edge to a hidden resource disappears with it, and so does the file that declared it.
 */
export function visible(graph: Graph, directory: InventoryDirectory, context: Context): Graph {
  const local = new Set<string>(LOCAL_KINDS);
  const own = graph.nodes.filter((n) =>
    n.ref === null
      ? n.parent === null && local.has(n.kind)
      : directory.resolve(context, n.ref) !== null,
  );
  const shown = new Set(own.map((n) => n.key));
  const nodes = graph.nodes.filter(
    (n) => shown.has(n.key) || (n.ref === null && n.parent !== null && shown.has(n.parent)),
  );
  for (const node of nodes) shown.add(node.key);
  const inside = (keys: string[]) => keys.every((key) => shown.has(key));
  const trim = <T extends { evidence: Evidence[] }>(item: T): T => ({
    ...item,
    evidence: item.evidence.filter(
      (e) => e.origin === "provider" || (e.declaredBy !== null && shown.has(e.declaredBy)),
    ),
  });
  return {
    ...graph,
    nodes: nodes.map(trim),
    edges: graph.edges.filter((e) => inside([e.from, e.to])).map(trim),
    issues: graph.issues.filter((i) => i.subjects.length > 0 && inside(i.subjects)).map(trim),
  };
}

export interface GraphPage {
  nodes: Node[];
  /** Edges that start or end at a node on this page. */
  edges: Edge[];
  issues: Issue[];
}

/** Lists or searches one graph under the caller's grant. No provider is involved. */
export async function queryGraph(
  session: Session,
  operation: OperationDescriptor,
  graph: Graph,
  asked: GraphQuery,
): Promise<Answer<GraphPage>> {
  const { host, context } = session;
  if (graph.environment !== context.environment) {
    throw new ConnectorError("policy_denied", "the graph is about another environment");
  }
  await session.local(operation, graph.evidenceClass);
  const { cursor, limit = DEFAULT_LIMIT, ...question } = asked;
  const binding = {
    context,
    operationId: operation.id,
    query: { ...question, graph: graph.digest },
    revision: session.revision,
  };
  const now = host.clock.now();
  const after = cursor === undefined ? "" : host.cursors.open(binding, cursor, now);
  const mine = visible(graph, host.directory, context);
  const wanted = asked.query?.toLowerCase();
  const id = (n: Node) => `${n.key} ${n.origin}`;
  const matches = mine.nodes
    .filter(
      (n) =>
        (asked.kinds === undefined || asked.kinds.includes(n.kind)) &&
        (asked.scopeAlias === undefined || n.ref?.scopeAlias === asked.scopeAlias) &&
        (asked.filter === undefined || (n.key.split("/")[2] ?? "").includes(asked.filter)) &&
        (wanted === undefined || searchText(n, mine.edges).includes(wanted)) &&
        id(n) > after,
    )
    .sort((a, b) => (id(a) < id(b) ? -1 : 1));
  const nodes = matches.slice(0, limit);
  const last = nodes.at(-1);
  const shown = new Set(nodes.map((n) => n.key));
  // A file we could not read may have held anything. The answer says so without naming the file.
  for (const { code, subjects } of graph.issues) {
    if (subjects.length === 0 && !session.isMissing("source files", code)) {
      session.miss("source files", code);
    }
  }
  return {
    data: {
      nodes,
      edges: mine.edges.filter((e) => shown.has(e.from) || shown.has(e.to)),
      issues: mine.issues.filter((i) => i.subjects.some((s) => shown.has(s))),
    },
    items: nodes.length,
    next:
      matches.length > nodes.length && last !== undefined
        ? host.cursors.seal(binding, id(last), now)
        : null,
  };
}

const searchText = (node: Node, edges: Edge[]): string =>
  [
    ...[node.key, node.reason ?? "", ...Object.values(node.attributes).flat()],
    ...edges.flatMap((e) =>
      e.from === node.key || e.to === node.key ? [e.type, e.via ?? ""] : [],
    ),
  ]
    .join("\n")
    .toLowerCase();
