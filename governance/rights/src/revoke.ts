import { sha256 } from "@generatedart/contracts";
import { evaluateValidGraph, graphDigest } from "./evaluate.ts";
import {
  dependencies,
  dependents,
  eventsInForce,
  graphProblems,
  isInstant,
  resolvesOwnGrant,
} from "./graph.ts";
import { RIGHTS_PURPOSES } from "./types.ts";
import type { EventsInForce } from "./graph.ts";
import type { Grant, Outcome, Purpose, RightsEvent, RightsGraph } from "./types.ts";

export class RightsGraphError extends Error {}

export interface RevocationReceipt {
  schemaVersion: "revocation-receipt/1";
  event: Pick<RightsEvent, "id" | "kind" | "target" | "at" | "reason">;
  graphBefore: string;
  graphAfter: string;
  /** Every node and purpose whose answer changed, including things built on the target. */
  changes: { node: string; purpose: Purpose; before: Outcome; after: Outcome }[];
  /** Changed nodes with copies nobody can recall. A person must decide what to say about them. */
  notRecallable: string[];
}

/** Append an event and report its effect. The input graph is not modified. */
export function applyEvent(
  graph: RightsGraph,
  event: RightsEvent,
): { graph: RightsGraph; receipt: RevocationReceipt } {
  const next: RightsGraph = { ...graph, events: [...graph.events, event] };
  const problems = [...graphProblems(graph), ...graphProblems(next)];
  if (event.kind === "resolve" && resolvesOwnGrant(graph, event))
    problems.push(`event ${event.id} is resolved by the actor who recorded the grant`);
  if (problems.length) throw new RightsGraphError(problems.join("; "));

  // Validation above guarantees that every target exists.
  const target = (e: RightsEvent): string => {
    if (e.target.type === "node") return e.target.id;
    if (e.target.type === "grant") {
      return graph.grants.find((x) => x.id === e.target.id)?.subject ?? "";
    }
    const prior = graph.events.find((x) => x.id === e.target.id);
    return prior ? target(prior) : "";
  };
  const graphBefore = graphDigest(graph);
  const graphAfter = graphDigest(next);
  const changes: RevocationReceipt["changes"] = [];
  for (const node of dependents(graph, target(event))) {
    for (const purpose of RIGHTS_PURPOSES) {
      const req = { subject: node, purpose, at: event.at };
      const before = evaluateValidGraph(graph, graphBefore, req).outcome;
      const after = evaluateValidGraph(next, graphAfter, req).outcome;
      if (before !== after) changes.push({ node, purpose, before, after });
    }
  }
  const changed = new Set(changes.map((c) => c.node));
  return {
    graph: next,
    receipt: {
      schemaVersion: "revocation-receipt/1",
      event: {
        id: event.id,
        kind: event.kind,
        target: event.target,
        at: event.at,
        reason: event.reason,
      },
      graphBefore,
      graphAfter,
      changes,
      notRecallable: graph.nodes
        .filter((n) => n.durableCopies && changed.has(n.id))
        .map((n) => n.id),
    },
  };
}

export interface RetrievalEntry {
  entryId: string;
  nodes: string[];
}
export interface AuditMarker {
  entryDigest: string;
  graphDigest: string;
  at: string;
}

/**
 * Re-check a retrieval index. Denied entries are purged and leave only a marker
 * without content or names. Entries awaiting review are suspended, not destroyed.
 */
export function sweepIndex<T extends RetrievalEntry>(graph: RightsGraph, entries: T[], at: string) {
  const problems = graphProblems(graph);
  if (problems.length || !isInstant(at))
    throw new RightsGraphError(problems.join("; ") || "invalid time");
  const digest = graphDigest(graph);
  const kept: T[] = [],
    suspended: T[] = [],
    markers: AuditMarker[] = [];
  for (const entry of entries) {
    const outcomes = entry.nodes.map(
      (subject) => evaluateValidGraph(graph, digest, { subject, purpose: "index", at }).outcome,
    );
    if (outcomes.includes("denied"))
      markers.push({ entryDigest: sha256(entry.entryId), graphDigest: digest, at });
    else if (outcomes.length === 0 || outcomes.includes("pending_review")) suspended.push(entry);
    else kept.push(entry);
  }
  return { kept, suspended, markers };
}

export type RetentionAction = "retain" | "hold" | "review" | "purge";
export interface Retention {
  action: RetentionAction;
  until: string | null;
}
const LAST = Date.parse("9999-12-31T23:59:59.999Z");
const PURGE: Retention = { action: "purge", until: null };

function keepUntil(inForce: EventsInForce, x: Grant, at: string): string | null {
  const stops = inForce("grant", x.id)
    .filter((e) => e.kind === "withdraw" || e.kind === "takedown")
    .map((e) => e.at);
  const end = [...stops, ...(x.expiresAt === null ? [] : [x.expiresAt])].sort()[0];
  if (end === undefined) return null;
  const days = x.retention.daysAfterEnd;
  // Years beyond 9999 get a sign, and then instants no longer sort as text.
  if (days !== null)
    return new Date(Math.min(Date.parse(end) + days * 86_400_000, LAST)).toISOString();
  return at < end ? end : "unstated";
}

/**
 * What to do with stored derived copies of `node` at `at`.
 * `hold` keeps bytes for a dispute but permits no use. `review` means nobody
 * recorded a retention rule. A disputed grant has not ended, so it still gives `retain`.
 */
export function retention(graph: RightsGraph, node: string, at: string): Retention {
  const problems = graphProblems(graph);
  if (problems.length || !isInstant(at))
    throw new RightsGraphError(problems.join("; ") || "invalid time");
  if (!graph.nodes.some((n) => n.id === node)) return { action: "review", until: null };
  const order: RetentionAction[] = ["retain", "hold", "review", "purge"];
  const inForce = eventsInForce(graph, at);
  const each = dependencies(graph, node).map((id): Retention => {
    const onNode = inForce("node", id).map((e) => e.kind);
    if (onNode.includes("withdraw") || onNode.includes("takedown")) return PURGE;
    if (onNode.length > 0) return { action: "hold", until: null };
    const grants = graph.grants.filter((x) => x.subject === id && x.validFrom <= at);
    // Each grant lets copies stay until some instant, forever (null), or an unstated time.
    const limits = grants.map((x) => keepUntil(inForce, x, at));
    if (limits.includes(null)) return { action: "retain", until: null };
    const latest = limits
      .filter((l) => l !== null && l !== "unstated" && at < l)
      .sort()
      .at(-1);
    if (latest) return { action: "retain", until: latest };
    if (limits.length === 0 || limits.includes("unstated"))
      return { action: "review", until: null };
    return PURGE;
  });
  const action = each
    .map((e) => e.action)
    .reduce((a, b) => (order.indexOf(b) > order.indexOf(a) ? b : a));
  const until =
    action === "retain"
      ? (each
          .map((e) => e.until)
          .filter((u) => u !== null)
          .sort()[0] ?? null)
      : null;
  return { action, until };
}
