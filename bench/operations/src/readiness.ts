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

export type DependencyStatus =
  "ready" | "failed" | "missing" | "stale" | "synthetic-only" | "unverified" | "unknown";

export function dependencyStatus(
  d: DependencyEvidence,
  now: number,
  maxAgeMs: number,
): DependencyStatus {
  if (d.exercised === "failed") return "failed";
  if (d.configured === "no" || d.observed === "no") return "missing";
  if (d.exercised === "unknown")
    return d.configured === "unknown" && d.observed === "unknown" ? "unknown" : "unverified";
  if (d.evidenceClass !== "observed") return "synthetic-only";
  if (d.at === null || !(d.at <= now && now - d.at <= maxAgeMs)) return "stale";
  return d.configured === "yes" ? "ready" : "unverified";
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
    (health && !(health.httpStatus !== null && health.httpStatus >= 200 && health.httpStatus < 300)
      ? "health: no success answer"
      : null);
  if (contradiction) gaps.push(contradiction);
  if (required.length === 0) gaps.push("no required dependency is named");

  const bad = statuses.some((s) => s.status === "failed" || s.status === "missing");
  return {
    schema: "generatedart.operations/v1",
    liveness:
      health === null
        ? "unknown"
        : health.httpStatus !== null && health.httpStatus >= 200 && health.httpStatus < 300
          ? "answers"
          : "silent",
    readiness: bad || contradiction ? "not-ready" : gaps.length > 0 ? "unknown" : "ready",
    dependencies: statuses,
    gaps,
  };
}

/** A health page can say "ok" at the top and report an error below. */
export function healthContradiction(health: HealthAnswer | null): string | null {
  if (!health || typeof health.body !== "object" || health.body === null) return null;
  const body = health.body as Record<string, unknown>;
  const { status, ...parts } = body;
  const failing = Object.entries(parts).some(
    ([, v]) => typeof v === "string" && /^(?:error|fail|down|unknown)/i.test(v),
  );
  if (!failing) return null;
  return status === "ok" ? "health: says ok while a dependency reports an error" : "health: error";
}
