import { closed, nullable, oneOf, str, type Check } from "@generatedart/security-policy";

/**
 * Four separate questions about one dependency. None of them answers another:
 * a declared binding may not exist, and a page that answers may not reach it.
 */
export type Answer = "yes" | "no" | "unknown";

export interface DependencyEvidence {
  name: string;
  kind: "d1" | "kv" | "r2" | "queue" | "cron" | "browser" | "secret" | "external";
  /** Declared in the configuration of the environment in question. */
  configured: Answer;
  /** Seen to exist by reading its state. */
  observed: Answer;
  /** A real operation went through it and its effect was read back. */
  exercised: "passed" | "failed" | "unknown";
  evidenceClass: "observed" | "synthetic" | null;
  /** When the exercise ran, in milliseconds. */
  at: number | null;
}

const answer = oneOf("yes", "no", "unknown");
const shape: Check = closed({
  name: str(/^[\w.-]+$/, 100),
  kind: oneOf("d1", "kv", "r2", "queue", "cron", "browser", "secret", "external"),
  configured: answer,
  observed: answer,
  exercised: oneOf("passed", "failed", "unknown"),
  evidenceClass: nullable(oneOf("observed", "synthetic")),
  at: (v, at) => (v === null || typeof v === "number" ? null : `${at}: expected number`),
});

export type DependencyStatus =
  "ready" | "failed" | "missing" | "stale" | "synthetic-only" | "unverified" | "unknown";

export function dependencyStatus(
  d: DependencyEvidence,
  now: number,
  maxAgeMs: number,
): DependencyStatus {
  // An answer that this code does not know is no answer.
  if (shape(d, "dependency")) return "unknown";
  if (d.exercised === "failed") return "failed";
  if (d.configured === "no" || d.observed === "no") return "missing";
  if (d.exercised === "unknown")
    return d.configured === "unknown" && d.observed === "unknown" ? "unknown" : "unverified";
  if (d.evidenceClass !== "observed") return "synthetic-only";
  if (d.at === null || !(d.at <= now && now - d.at <= maxAgeMs)) return "stale";
  return d.configured === "yes" && d.observed === "yes" ? "ready" : "unverified";
}

export interface HealthAnswer {
  httpStatus: number | null;
  body: unknown;
}

export interface Assessment {
  schema: "generatedart.operations/v1";
  /** The process answered. It says nothing about any dependency. */
  liveness: "answers" | "silent" | "unknown";
  readiness: "ready" | "not-ready" | "unknown";
  dependencies: { name: string; status: DependencyStatus }[];
  gaps: string[];
}

export function assess(
  health: HealthAnswer | null,
  dependencies: readonly DependencyEvidence[],
  required: readonly string[],
  now: number,
  maxAgeMs = 15 * 60_000,
): Assessment {
  const gaps: string[] = [];
  const statuses = dependencies.map((d) => ({
    name: d.name,
    status: dependencyStatus(d, now, maxAgeMs),
  }));
  const seen = new Set(statuses.map((s) => s.name));
  if (seen.size !== statuses.length) gaps.push("a dependency is listed twice");
  for (const name of required) if (!seen.has(name)) statuses.push({ name, status: "unknown" });
  for (const s of statuses) if (s.status !== "ready") gaps.push(`${s.name}: ${s.status}`);
  const contradiction =
    healthContradiction(health) ??
    (health && !answers(health) ? "health: no success answer" : null);
  if (contradiction) gaps.push(contradiction);
  else if (!health) gaps.push("health: no answer");
  else if (!understood(health.body)) gaps.push("health: body not understood");
  if (required.length === 0) gaps.push("no required dependency is named");

  const bad = statuses.some((s) => s.status === "failed" || s.status === "missing");
  return {
    schema: "generatedart.operations/v1",
    liveness: health === null ? "unknown" : answers(health) ? "answers" : "silent",
    readiness: bad || contradiction ? "not-ready" : gaps.length > 0 ? "unknown" : "ready",
    dependencies: statuses,
    gaps,
  };
}

const answers = (h: HealthAnswer): boolean =>
  h.httpStatus !== null && h.httpStatus >= 200 && h.httpStatus < 300;

const GOOD = /^(?:ok|pass|passed|up|healthy|ready)$/i;
const BAD =
  /^(?:error|fail|down|unknown|degraded|timeout|unavailable|unhealthy|offline|not(?![a-z])|not_?(?:ok|ready|available|connected|found|healthy|running))/i;
/**
 * Top-level fields whose plain value describes the service and not its health. A word that is not
 * known to be bad passes as a description.
 */
const INFORMATION = new Set(["time", "timestamp", "version", "uptime", "service", "environment"]);
/** `true` means healthy under the first names and unhealthy under the second. */
const GOOD_KEY = /^(?:ok|up|healthy|ready|success|connected|available)$/i;
const BAD_KEY =
  /error|fail|degraded|down|timeout|unhealthy|unavailable|unready|disconnected|maintenance|outage|offline|not_?(?:ok|ready|available|connected|healthy)/i;

type Signal = "good" | "bad" | "unclear";
function signal(key: string, value: unknown): Signal {
  if (value === false) return BAD_KEY.test(key) ? "unclear" : "bad";
  if (value === true) return BAD_KEY.test(key) ? "bad" : GOOD_KEY.test(key) ? "good" : "unclear";
  if (typeof value !== "string") return "unclear";
  if (BAD.test(value)) return "bad";
  return GOOD.test(value) && !BAD_KEY.test(key) ? "good" : "unclear";
}

/** What each value in the body says about health. An empty object or list says nothing clear. */
function* signals(body: unknown, key = "", depth = 0): Generator<Signal> {
  if (typeof body !== "object" || body === null) {
    const isInformation = depth === 1 && INFORMATION.has(key);
    const isPlain = typeof body === "number" || (typeof body === "string" && !BAD.test(body));
    if (!isInformation) yield signal(key, body);
    else if (!isPlain) yield "unclear";
    return;
  }
  const entries = Object.entries(body);
  if (entries.length === 0 || depth > 5) yield "unclear";
  else
    for (const [k, v] of entries) {
      // `errors: { db: ... }` names a fault, whatever its parts say.
      if (typeof v === "object" && v !== null && BAD_KEY.test(k)) yield "unclear";
      yield* signals(v, Array.isArray(body) ? key : k, depth + 1);
    }
}
/** At least one good signal, and nothing else. */
function understood(body: unknown): boolean {
  const all = [...signals(body)];
  return typeof body === "object" && all.length > 0 && all.every((s) => s === "good");
}

/** A health page can say "ok" at the top and report an error below. */
export function healthContradiction(health: HealthAnswer | null): string | null {
  if (!health || ![...signals(health.body)].includes("bad")) return null;
  const status = (health.body as { status?: unknown } | null)?.status;
  return typeof status === "string" && GOOD.test(status)
    ? "health: says ok while a dependency reports an error"
    : "health: error";
}
