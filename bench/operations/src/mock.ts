import { decide, type Actor, type Matrix, type Resource, type Role, type Route } from "./matrix.ts";

/**
 * A synthetic API that applies the reviewed table to records in memory. It is a
 * model for rehearsals. It never runs or contacts the product.
 */
export interface Session {
  userId: string;
  expiresAt: number;
}
export interface Faults {
  db?: "read" | "write";
  queue?: boolean;
  kv?: boolean;
}
export interface Request {
  route: string;
  token?: string;
  service?: boolean;
  resourceId?: string;
}
export interface Response {
  status: number;
  /** Where the request stopped. Null after success. */
  at: string | null;
}

/** The state that a route moves its project to. */
const NEXT_STATE: Record<string, string> = {
  "POST /projects/:slug/submit": "review",
  "POST /projects/:slug/approve": "approved",
  "POST /projects/:slug/archive": "archived",
};

export class MockApi {
  readonly users = new Map<string, { role: Role | null; wallet: string | null }>();
  /** The durable session records and their cache. */
  readonly sessions = new Map<string, Session>();
  readonly cache = new Map<string, string>();
  readonly resources = new Map<string, Resource>();
  readonly writes: { table: string; route: string }[] = [];
  readonly queued: { queue: string; route: string }[] = [];
  readonly audit: { route: string; actor: string | null }[] = [];
  readonly #routes: Map<string, Route>;
  faults: Faults = {};
  now = 0;
  limitPerWindow = Infinity;
  #used = new Map<string, number>();

  constructor(matrix: Matrix) {
    this.#routes = new Map(matrix.routes.map((r) => [r.route, r]));
  }

  /** The number of records of any kind that requests have created. */
  get effects(): number {
    return this.writes.length + this.queued.length + this.audit.length;
  }

  /** The cache is a hint. The durable record decides, including its expiry. */
  #actor(request: Request): Actor {
    if (request.service) return { kind: "service", id: null, role: null, wallet: null };
    const session = request.token === undefined ? undefined : this.sessions.get(request.token);
    const user =
      session && this.now < session.expiresAt ? this.users.get(session.userId) : undefined;
    if (!session || !user) return { kind: "anonymous", id: null, role: null, wallet: null };
    return { kind: "user", id: session.userId, role: user.role, wallet: user.wallet };
  }

  /** True when the cache would still admit a session that is no longer valid. */
  staleInCache(token: string): boolean {
    const session = this.sessions.get(token);
    return this.cache.has(token) && !(session && this.now < session.expiresAt);
  }

  handle(request: Request): Response {
    const route = this.#routes.get(request.route);
    if (!route) return { status: 404, at: "route" };
    // The product answers its health route also when the database query fails.
    if (this.faults.kv || (this.faults.db === "read" && request.route !== "GET /health"))
      return { status: 500, at: "dependency" };
    const actor = this.#actor(request);
    const key = actor.id ?? actor.kind;
    const used = (this.#used.get(key) ?? 0) + 1;
    this.#used.set(key, used);
    if (used > this.limitPerWindow) return { status: 429, at: "quota" };

    const resource =
      request.resourceId === undefined ? null : (this.resources.get(request.resourceId) ?? null);
    const verdict = decide(route, actor, resource);
    if (!verdict.allow) return { status: verdict.status, at: verdict.at };
    if (this.faults.db === "write" && (route.writes.length > 0 || route.audit))
      return { status: 500, at: "db" };

    // The handlers write first and send to the queue afterwards.
    for (const table of route.writes) this.writes.push({ table, route: route.route });
    const next = NEXT_STATE[route.route];
    if (resource && next !== undefined) resource.state = next;
    if (route.audit) this.audit.push({ route: route.route, actor: actor.id });
    if (route.queues.length > 0 && this.faults.queue) return { status: 500, at: "queue" };
    for (const queue of route.queues) this.queued.push({ queue, route: route.route });
    return { status: 200, at: null };
  }

  nextWindow() {
    this.#used = new Map();
  }
}

/**
 * Finds state that a failed queue send left behind: the record moved on, the
 * message was never sent, and a retry is refused because the state has changed.
 */
export function lostMessages(api: MockApi, route: Route): number {
  if (route.queues.length === 0 || route.writes.length === 0) return 0;
  const wrote = api.writes.filter((w) => w.route === route.route).length / route.writes.length;
  const sent = api.queued.filter((q) => q.route === route.route).length / route.queues.length;
  return wrote - sent;
}

/** What a reader can say about a queue from its own numbers. */
export function queueStatus(q: {
  oldestAgeMs: number | null;
  deadLetters: number | null;
  consumers: number | null;
  maxAgeMs: number;
}): "flowing" | "delayed" | "dead-letters" | "no-consumer" | "unknown" {
  const counts = [q.consumers, q.deadLetters, q.oldestAgeMs, q.maxAgeMs];
  if (!counts.every((n) => Number.isSafeInteger(n) && Number(n) >= 0)) return "unknown";
  if (q.consumers === 0) return "no-consumer";
  if (Number(q.deadLetters) > 0) return "dead-letters";
  return Number(q.oldestAgeMs) > q.maxAgeMs ? "delayed" : "flowing";
}

/** A rollback counts only when the old version answers and its data is readable. */
export function rollbackStatus(r: {
  target: string;
  running: string | null;
  schemaCompatible: boolean | null;
  readBack: boolean | null;
}): "recovered" | "failed" | "unknown" {
  if (typeof r.running !== "string" || r.running === "" || r.target === "") return "unknown";
  if (typeof r.schemaCompatible !== "boolean" || typeof r.readBack !== "boolean") return "unknown";
  return r.running === r.target && r.schemaCompatible && r.readBack ? "recovered" : "failed";
}
