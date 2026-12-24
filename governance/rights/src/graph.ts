import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { RightsGraph } from "./types.ts";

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
  const grants = ids("grant", g.grants);
  ids("event", g.events);
  const events = new Map(g.events.map((e) => [e.id, e]));

  for (const e of g.edges) {
    for (const end of [e.from, e.to])
      if (!nodes.has(end)) out.push(`edge names unknown node ${end}`);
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

/** The subject and everything it needs rights in, following edges transitively. */
export function dependencies(g: RightsGraph, subject: string): string[] {
  return reach(
    g.edges.map((e) => [e.from, e.to] as [string, string]),
    subject,
  );
}

/** The node and everything built on it. */
export function dependents(g: RightsGraph, node: string): string[] {
  return reach(
    g.edges.map((e) => [e.to, e.from] as [string, string]),
    node,
  );
}

function reach(pairs: [string, string][], start: string): string[] {
  const seen = new Set([start]);
  for (const id of seen) for (const [a, b] of pairs) if (a === id) seen.add(b);
  return [...seen].sort();
}
