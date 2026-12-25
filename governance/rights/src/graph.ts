import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { RightsEvent, RightsGraph } from "./types.ts";

const ajv = new Ajv2020({
  allErrors: true,
  strict: true,
  strictTypes: false,
  strictRequired: false,
});
const load = (name: string) =>
  ajv.compile(
    JSON.parse(readFileSync(new URL(`../schemas/${name}`, import.meta.url), "utf8")) as object,
  );
const graphShape = load("rights-graph.v1.schema.json");
const decisionShape = load("eligibility-decision.v2.schema.json");

/** Problems name a location and a rule, never a value. */
const problemsFrom = (validate: typeof graphShape, value: unknown): string[] =>
  validate(value)
    ? []
    : (validate.errors ?? []).map((e) => `${e.instancePath || "/"} fails ${e.keyword}`);

export const decisionProblems = (value: unknown): string[] => problemsFrom(decisionShape, value);

export function isInstant(text: unknown): text is string {
  if (typeof text !== "string") return false;
  const ms = Date.parse(text);
  // Date.parse rolls some impossible dates over, so compare the round trip.
  return !Number.isNaN(ms) && new Date(ms).toISOString() === text;
}

/** Shape, reference and time problems. An empty list means the graph can be evaluated. */
export function graphProblems(value: unknown): string[] {
  const shape = problemsFrom(graphShape, value);
  if (shape.length) return shape;
  const g = value as RightsGraph;
  const out: string[] = [];

  const ids = (label: string, list: { id: string }[]) => {
    const seen = new Set<string>();
    for (const { id } of list) {
      if (seen.has(id)) out.push(`duplicate ${label} id ${id}`);
      seen.add(id);
    }
    return seen;
  };
  const nodes = ids("node", g.nodes);
  const kinds = new Map(g.nodes.map((n) => [n.id, n.kind]));
  const grants = ids("grant", g.grants);
  ids("event", g.events);
  const events = new Map(g.events.map((e) => [e.id, e]));

  for (const e of g.edges) {
    for (const end of [e.from, e.to])
      if (!nodes.has(end)) out.push(`edge names unknown node ${end}`);
    // Turned round, or drawn from something else, it would hide what a model learned from.
    if (e.relation === "trained-on" && kinds.get(e.from) !== "model-weights")
      out.push(`trained-on edge starts at ${e.from}, which is not model weights`);
  }
  for (const x of g.grants) {
    if (!nodes.has(x.subject)) out.push(`grant ${x.id} names unknown node ${x.subject}`);
    for (const p of x.permits)
      if (x.prohibits.includes(p)) out.push(`grant ${x.id} permits and prohibits ${p}`);
    for (const t of [x.validFrom, x.expiresAt, ...x.evidence.map((e) => e.verifiedAt)]) {
      if (t != null && !isInstant(t)) out.push(`grant ${x.id} has an impossible time`);
    }
    if (x.expiresAt !== null && x.expiresAt <= x.validFrom)
      out.push(`grant ${x.id} ends before it starts`);
  }
  for (const e of g.events) {
    if (!isInstant(e.at)) out.push(`event ${e.id} has an impossible time`);
    if (e.target.type === "node" && !nodes.has(e.target.id))
      out.push(`event ${e.id} names unknown node ${e.target.id}`);
    if (e.target.type === "grant" && !grants.has(e.target.id))
      out.push(`event ${e.id} names unknown grant ${e.target.id}`);
    if (e.kind === "resolve") {
      const prior = events.get(e.target.id);
      if (!prior) out.push(`event ${e.id} resolves unknown event ${e.target.id}`);
      else if (prior.kind === "resolve" || prior.kind === "withdraw") {
        out.push(`event ${e.id} cannot resolve a ${prior.kind}; record a new grant instead`);
      } else if (prior.at > e.at) out.push(`event ${e.id} predates the event it resolves`);
      else if (prior.actor === e.actor)
        out.push(`event ${e.id} is resolved by the actor who raised it`);
    }
  }
  return out;
}

const key = ({ type, id }: RightsEvent["target"]) => `${type}:${id}`;

/** Who recorded the grants that concern each node and each grant. */
function recorders(g: RightsGraph): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const x of g.grants) {
    for (const target of [`grant:${x.id}`, `node:${x.subject}`]) {
      const names = out.get(target);
      if (names) names.add(x.recordedBy);
      else out.set(target, new Set([x.recordedBy]));
    }
  }
  return out;
}

/** Whoever recorded a grant cannot settle an event that concerns it, or its node. */
export function resolvesOwnGrant(g: RightsGraph, resolution: RightsEvent): boolean {
  const prior = g.events.find((e) => e.id === resolution.target.id);
  return prior !== undefined && recorders(g).get(key(prior.target))?.has(resolution.actor) === true;
}

/** Looks up the events in force for one node or grant. */
export type EventsInForce = (type: "node" | "grant", id: string) => readonly RightsEvent[];

/**
 * The events recorded by `at` and not resolved by then. A resolution by somebody who recorded
 * a grant it concerns settles nothing, also when that grant came later. The event then counts
 * as a dispute, whatever it was: nothing is permitted, and nothing is deleted, until somebody
 * else resolves it. `retention` says `hold` for such a node and `retain` for such a grant.
 */
export function eventsInForce(g: RightsGraph, at: string): EventsInForce {
  const known = new Map(g.events.map((e) => [e.id, e]));
  const names = recorders(g);
  const settled = new Set<string>();
  const reopened = new Set<string>();
  for (const e of g.events) {
    const prior = known.get(e.target.id);
    if (e.kind !== "resolve" || e.at > at || !prior) continue;
    (names.get(key(prior.target))?.has(e.actor) ? reopened : settled).add(prior.id);
  }
  const out = new Map<string, RightsEvent[]>();
  for (const e of g.events) {
    if (e.kind === "resolve" || e.at > at || settled.has(e.id)) continue;
    const event = reopened.has(e.id) ? { ...e, kind: "dispute" as const } : e;
    const list = out.get(key(e.target));
    if (list) list.push(event);
    else out.set(key(e.target), [event]);
  }
  return (type, id) => out.get(key({ type, id })) ?? [];
}

/** Neighbours by node, so that a walk touches each edge once. */
export type Links = ReadonlyMap<string, readonly string[]>;
export function links(pairs: Iterable<readonly [string, string]>): Links {
  const out = new Map<string, string[]>();
  for (const [a, b] of pairs) {
    const list = out.get(a);
    if (list) list.push(b);
    else out.set(a, [b]);
  }
  return out;
}

/** The starting nodes and everything reachable from them. */
export function reach(from: Iterable<string>, next: Links): Set<string> {
  const seen = new Set(from);
  for (const id of seen) for (const to of next.get(id) ?? []) seen.add(to);
  return seen;
}

/** The subject and everything it needs rights in, following edges transitively. */
export const dependencies = (g: RightsGraph, subject: string): string[] =>
  [...reach([subject], links(g.edges.map((e) => [e.from, e.to] as const)))].sort();

/** The node and everything built on it. */
export const dependents = (g: RightsGraph, node: string): string[] =>
  [...reach([node], links(g.edges.map((e) => [e.to, e.from] as const)))].sort();
