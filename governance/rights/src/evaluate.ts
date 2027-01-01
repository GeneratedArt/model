import { canonicalize, structuredDigest } from "@generatedart/contracts";
import {
  decisionProblems,
  graphProblems,
  isInstant,
  links,
  reach,
  eventsInForce,
} from "./graph.ts";
import { RIGHTS_PURPOSES } from "./types.ts";
import type { EventsInForce } from "./graph.ts";
import type {
  EligibilityDecision,
  EligibilityRequest,
  Grant,
  Obligation,
  Outcome,
  Purpose,
  Reason,
  RequestContext,
  RightsEvent,
  RightsGraph,
  StatedContext,
} from "./types.ts";

export const POLICY_VERSION = "rights-policy/1.8.1";

/** Bases that record what somebody assumed, not what a rights holder agreed to. */
const WEAK_BASES = new Set(["platform-default", "public-url", "unknown"]);
/** General terms that say nothing specific about training. */
const NOT_TRAINING_CONSENT = new Set(["license", "public-domain"]);
/** Things made from something else. */
const MADE_FROM_INPUTS = new Set(["output", "derivative", "model-weights"]);
/** What can be the substance of a made thing. A font or a tool alone cannot. */
const MATERIAL = new Set(["artist-source", "asset", "texture", "dataset"]);
/** What does the making. It needs rights too, but it is not what a work is made of. */
const TOOLS = new Set(["platform-software", "dependency"]);
const RANK: Record<Outcome, number> = { eligible: 0, pending_review: 1, denied: 2 };

export const worst = (outcomes: Outcome[]): Outcome =>
  outcomes.reduce<Outcome>((a, b) => (RANK[b] > RANK[a] ? b : a), "eligible");

const has = (events: readonly RightsEvent[], ...kinds: RightsEvent["kind"][]) =>
  events.some((e) => kinds.includes(e.kind));

type Verdict = [Outcome, string];

/** null when the grant is in force at `at`, otherwise why not. */
function lapse(inForce: EventsInForce, x: Grant, at: string): string | null {
  if (has(inForce("grant", x.id), "withdraw", "takedown")) return "GRANT_WITHDRAWN";
  if (x.expiresAt !== null && at >= x.expiresAt) return "GRANT_EXPIRED";
  if (at < x.validFrom) return "GRANT_NOT_STARTED";
  return null;
}

/** null when the basis is proven, otherwise what a reviewer must settle. */
function doubt(inForce: EventsInForce, x: Grant, at: string): string | null {
  if (has(inForce("grant", x.id), "dispute", "quarantine")) return "GRANT_DISPUTED";
  if (x.evidence.some((e) => e.verification === "disputed")) return "EVIDENCE_DISPUTED";
  if (WEAK_BASES.has(x.basis.type)) return "BASIS_CANNOT_GRANT";
  const proven = x.evidence.some(
    (e) =>
      e.verification === "verified" &&
      (e.verifiedAt ?? "9999") <= at &&
      e.verifiedBy !== x.recordedBy,
  );
  return proven ? null : "EVIDENCE_UNVERIFIED";
}

/** Whether a limit is met, broken, or cannot be judged because the caller did not say. */
function limitCheck(x: Grant, { territory, venue, copies }: RequestContext): Verdict | null {
  const { territories, venues, maxCopies } = x.limits ?? {};
  const met: (boolean | undefined)[] = [];
  if (territories) met.push(territory === undefined ? undefined : territories.includes(territory));
  if (venues) met.push(venue === undefined ? undefined : venues.includes(venue));
  if (maxCopies !== undefined) {
    met.push(
      copies === undefined
        ? undefined
        : Number.isInteger(copies) && copies >= 1 && copies <= maxCopies,
    );
  }
  if (met.includes(false)) return ["denied", "OUTSIDE_LIMITS"];
  return met.includes(undefined) ? ["pending_review", "CONTEXT_REQUIRED"] : null;
}

function judgePermit(inForce: EventsInForce, x: Grant, req: EligibilityRequest): Verdict {
  const ended = lapse(inForce, x, req.at);
  if (ended) return ["denied", ended];
  const open = doubt(inForce, x, req.at);
  if (open) return ["pending_review", open];
  if (req.purpose === "training" && NOT_TRAINING_CONSENT.has(x.basis.type)) {
    return ["pending_review", "TRAINING_NEEDS_EXPLICIT_CONSENT"];
  }
  return limitCheck(x, req.context ?? {}) ?? ["eligible", "GRANTED"];
}

interface Judgement {
  reason: Reason;
  /** The grant relied on. Set only when the node is eligible. */
  grant: Grant | null;
}

/** Decide one node on its own. The rules and their order are documented in README.md. */
function judgeNode(
  g: RightsGraph,
  inForce: EventsInForce,
  node: string,
  req: EligibilityRequest,
): Judgement {
  const say = (outcome: Outcome, code: string, grant?: Grant): Judgement => ({
    reason: { node, outcome, code, ...(grant ? { grant: grant.id } : {}) },
    grant: outcome === "eligible" ? (grant ?? null) : null,
  });
  const onNode = inForce("node", node);
  if (has(onNode, "withdraw", "takedown", "quarantine")) return say("denied", "NODE_BLOCKED");
  if (has(onNode, "dispute")) return say("pending_review", "NODE_DISPUTED");

  const grants = g.grants.filter((x) => x.subject === node).sort((a, b) => (a.id < b.id ? -1 : 1));
  const live = grants.filter((x) => lapse(inForce, x, req.at) === null);
  const permits = grants
    .filter((x) => x.permits.includes(req.purpose))
    .map((grant) => ({ grant, verdict: judgePermit(inForce, grant, req) }));
  const granted = permits.find((p) => p.verdict[0] === "eligible");
  const held = permits.find((p) => p.verdict[0] === "pending_review");
  const lapsed = permits.find((p) => p.verdict[0] === "denied");
  const prohibitions = live.filter((x) => x.prohibits.includes(req.purpose));
  const firm = prohibitions.find((x) => doubt(inForce, x, req.at) === null);

  if (granted && prohibitions[0]) return say("pending_review", "GRANTS_CONFLICT", prohibitions[0]);
  if (firm) return say("denied", "PURPOSE_PROHIBITED", firm);
  if (granted) return say("eligible", "GRANTED", granted.grant);
  if (held) return say("pending_review", held.verdict[1], held.grant);
  // An unproven prohibition still needs a person, even beside a lapsed permission.
  if (prohibitions[0]) return say("pending_review", "PROHIBITION_UNVERIFIED", prohibitions[0]);
  if (lapsed) return say("denied", lapsed.verdict[1], lapsed.grant);
  const settled = live.find((x) => doubt(inForce, x, req.at) === null);
  if (settled) return say("denied", "PURPOSE_NOT_GRANTED", settled);
  return say("pending_review", "NO_VERIFIED_BASIS");
}

/**
 * Every judgement the subject depends on. Data a model was trained on must permit training
 * as well as the purpose asked about, or the missing consent would vanish one step later.
 */
function judgeClosure(g: RightsGraph, req: EligibilityRequest): Judgement[] {
  const inForce = eventsInForce(g, req.at);
  const needs = links(g.edges.map((e) => [e.from, e.to] as const));
  const closure = [...reach([req.subject], needs)].sort();
  const inside = new Set(closure);
  const kinds = new Map(g.nodes.map((n) => [n.id, n.kind]));
  const is = (set: ReadonlySet<string>, id: string) => set.has(kinds.get(id) ?? "");
  // Whatever weights are built from taught them, other weights included, however the edge is
  // labelled and also when it came through a tool. The tools themselves did not, unless an
  // edge says so.
  const edges = g.edges.filter((e) => inside.has(e.from));
  const named = edges.filter((e) => e.relation === "trained-on").map((e) => e.to);
  const built = edges.filter((e) => kinds.get(e.from) === "model-weights").map((e) => e.to);
  const taught = new Set([
    ...reach(named, needs),
    ...[...reach(built, needs)].filter((id) => !is(TOOLS, id)),
  ]);
  // Walk back from the material. An icon inside a tool says nothing about what the tool made.
  const declared = reach(
    closure.filter((id) => is(MATERIAL, id)),
    links(edges.filter((e) => !is(TOOLS, e.from)).map((e) => [e.to, e.from] as const)),
  );
  const undeclared = closure.filter((id) => is(MADE_FROM_INPUTS, id) && !declared.has(id));
  return [
    ...closure.map((id) => judgeNode(g, inForce, id, req)),
    ...(req.purpose === "training" ? [] : [...taught].sort()).map((id) =>
      judgeNode(g, inForce, id, { ...req, purpose: "training" }),
    ),
    ...undeclared.map((node): Judgement => ({
      reason: { node, outcome: "pending_review", code: "INPUTS_NOT_DECLARED" },
      grant: null,
    })),
  ];
}

/** A misspelled field would otherwise be dropped, and a limit judged without it. */
const readableContext = (context: unknown): boolean =>
  context === undefined ||
  (typeof context === "object" &&
    context !== null &&
    Object.entries(context).every(
      ([key, v]) =>
        v === undefined ||
        ((key === "territory" || key === "venue") && typeof v === "string") ||
        (key === "copies" && Number.isSafeInteger(v) && Number(v) >= 1),
    ));

const stated = (context: unknown): StatedContext => {
  const c = (typeof context === "object" && context !== null ? context : {}) as RequestContext;
  const words = (v: unknown) => (typeof v === "string" ? v : null);
  return {
    territory: words(c.territory),
    venue: words(c.venue),
    copies: Number.isFinite(c.copies) ? (c.copies ?? null) : null,
  };
};
/** The other way round, leaving out what was not stated. */
const asked = ({ territory, venue, copies }: StatedContext): RequestContext => ({
  ...(territory === null ? {} : { territory }),
  ...(venue === null ? {} : { venue }),
  ...(copies === null ? {} : { copies }),
});

const hold = (
  digest: string | null,
  {
    subject,
    purpose,
    at,
    context,
  }: Pick<EligibilityDecision, "subject" | "purpose"> & {
    at: string;
    context?: unknown;
  },
  code: string,
): EligibilityDecision => ({
  schemaVersion: "eligibility-decision/2",
  policyVersion: POLICY_VERSION,
  graphDigest: digest,
  subject,
  purpose,
  context: stated(context),
  evaluatedAt: at,
  validUntil: null,
  outcome: "pending_review",
  reasons: [{ node: subject, outcome: "pending_review", code }],
  obligations: [],
});

export function evaluateValidGraph(
  g: RightsGraph,
  digest: string,
  req: EligibilityRequest,
): EligibilityDecision {
  if (!RIGHTS_PURPOSES.includes(req.purpose)) return hold(digest, req, "UNKNOWN_PURPOSE");
  if (!isInstant(req.at)) return hold(digest, req, "INVALID_TIME");
  if (!g.nodes.some((n) => n.id === req.subject)) return hold(digest, req, "UNKNOWN_SUBJECT");

  const judged = judgeClosure(g, req);
  const outcome = worst(judged.map((j) => j.reason.outcome));
  const obligations: Obligation[] = [];
  const ends: string[] = [];
  if (outcome === "eligible") {
    for (const { reason, grant } of judged) {
      if (grant === null) throw new Error("an eligible node has no grant");
      const owe = (kind: Obligation["kind"], text: string | undefined) => {
        // One grant can answer for display and for training. What is owed is owed once.
        const known = obligations.some(
          (o) => o.node === reason.node && o.kind === kind && o.text === text,
        );
        if (text !== undefined && !known) obligations.push({ node: reason.node, kind, text });
      };
      if (grant.expiresAt !== null) ends.push(grant.expiresAt);
      if (grant.attribution.required) owe("attribution", grant.attribution.text);
      if (grant.aiDisclosure.required) owe("ai-disclosure", grant.aiDisclosure.text);
      for (const text of grant.conditions ?? []) owe("condition", text);
    }
    // A scheduled verification can change the selected grant and its obligations.
    ends.push(...g.events.map((e) => e.at).filter((t) => t > req.at));
    for (const grant of g.grants) {
      if (grant.validFrom > req.at) ends.push(grant.validFrom);
      for (const evidence of grant.evidence) {
        if (
          evidence.verification === "verified" &&
          evidence.verifiedBy !== grant.recordedBy &&
          evidence.verifiedAt !== undefined &&
          evidence.verifiedAt > req.at
        )
          ends.push(evidence.verifiedAt);
      }
    }
  }
  return {
    schemaVersion: "eligibility-decision/2",
    policyVersion: POLICY_VERSION,
    graphDigest: digest,
    subject: req.subject,
    purpose: req.purpose,
    context: stated(req.context),
    evaluatedAt: req.at,
    validUntil: ends.sort()[0] ?? null,
    outcome,
    reasons: judged.map((j) => j.reason),
    obligations,
  };
}

export const graphDigest = (g: RightsGraph): string => structuredDigest("rights-graph/v1", g);

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/**
 * The interface other sessions call. It never throws on bad data: an unreadable
 * graph or request is `pending_review`, so a crash cannot be mistaken for permission.
 */
export function decide(graph: unknown, request: EligibilityRequest): EligibilityDecision {
  return decideFrom(graph, request);
}

function decideFrom(
  graph: unknown,
  request: EligibilityRequest,
  preparedDigest?: string,
): EligibilityDecision {
  const raw = request as Partial<EligibilityRequest> | null | undefined;
  const context = stated(raw?.context);
  const named = {
    subject: text(raw?.subject),
    purpose: text(raw?.purpose),
    at: text(raw?.at),
    context,
  };
  try {
    if (preparedDigest === undefined && graphProblems(graph).length > 0)
      return hold(null, named, "INVALID_GRAPH");
    if (!readableContext(raw?.context)) return hold(null, named, "INVALID_CONTEXT");
    const valid = graph as RightsGraph;
    return evaluateValidGraph(valid, preparedDigest ?? graphDigest(valid), {
      ...named,
      purpose: named.purpose as Purpose,
      context: asked(context),
    });
  } catch {
    return hold(null, named, "INVALID_GRAPH");
  }
}

/**
 * May a stored decision still be relied on for this exact use? `use.at` is now. Another
 * purpose, place or number of copies is another question, so ask `decide` again. A decision in
 * an older format is not current.
 */
export function isCurrent(
  d: EligibilityDecision,
  graph: RightsGraph,
  use: EligibilityRequest,
): boolean {
  // Callers without types can pass anything. What cannot be read is not current.
  if (decisionProblems(d).length > 0 || graphProblems(graph).length > 0) return false;
  if (typeof (use as unknown) !== "object" || (use as unknown) === null) return false;
  if (d.outcome !== "eligible" || !isInstant(use.at) || use.at < d.evaluatedAt) return false;
  if (d.validUntil !== null && use.at >= d.validUntil) return false;
  // The graph is at hand, so an altered decision or another policy, graph or use shows.
  return canonicalize(d) === canonicalize(decide(graph, { ...use, at: d.evaluatedAt }));
}

/** Prepare an immutable, validated graph for a single bounded batch of decisions. */
export function prepareRights(input: RightsGraph) {
  const snapshot = structuredClone(input);
  if (graphProblems(snapshot).length > 0) throw new Error("invalid_rights_graph");
  const digest = graphDigest(snapshot);
  return {
    digest,
    decide: (request: EligibilityRequest) => decideFrom(snapshot, request, digest),
  };
}
