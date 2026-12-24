import { sha256 } from "@generatedart/contracts";
import {
  ConnectorError,
  createContext,
  refKey,
  type ActivityEvent,
  type AliasDirectory,
  type AuditSink,
  type AuthorizationDecision,
  type AuthorizationRequest,
  type Authorizer,
  type Clock,
  type Context,
  type CredentialBroker,
  type CredentialLease,
  type OperationDescriptor,
  type Provenance,
  type ResourceRef,
} from "../contracts/index.ts";

// Small in-memory stand-ins for the ports, so that a lane can be built before the real ones.
// Everything here is synthetic. The scripted provider and its fault paths belong to #71.

/** Time that moves only when a test drives it. */
export class VirtualClock implements Clock {
  #now: number;
  #sequence = 0;
  #timers: { at: number; order: number; run: () => void }[] = [];

  constructor(start = Date.parse("2026-01-01T00:00:00.000Z")) {
    this.#now = start;
  }

  now(): number {
    return this.#now;
  }

  after(ms: number, run: () => void): () => void {
    const timer = { at: this.#now + Math.max(0, ms), order: this.#sequence++, run };
    this.#timers.push(timer);
    return () => {
      this.#timers = this.#timers.filter((other) => other !== timer);
    };
  }

  /** Timers that were neither run nor cancelled. */
  get pending(): number {
    return this.#timers.length;
  }

  /** Moves time forward and runs what is due. */
  advance(ms: number): void {
    const end = this.#now + ms;
    for (let next = this.#next(); next !== undefined && next.at <= end; next = this.#next()) {
      this.#run(next);
    }
    this.#now = end;
  }

  /** Settles with `promise`, jumping to the next timer whenever everything waits. */
  async drive<T>(promise: Promise<T>): Promise<T> {
    const state = { settled: false };
    const settle = () => {
      state.settled = true;
    };
    promise.then(settle, settle);
    for (;;) {
      await new Promise((resolve) => setImmediate(resolve));
      if (state.settled) return promise;
      const next = this.#next();
      if (next === undefined) throw new Error("virtual clock: work is waiting on nothing");
      this.#run(next);
    }
  }

  #next() {
    return this.#timers.sort((a, b) => a.at - b.at || a.order - b.order)[0];
  }

  #run(timer: { at: number; run: () => void }): void {
    this.#timers = this.#timers.filter((other) => other !== timer);
    this.#now = timer.at;
    timer.run();
  }
}

export function fixtureContext(fields: Partial<Context> = {}): Context {
  return createContext({
    projectKey: "atlas",
    principalId: "agent:fixture",
    environment: "development",
    requestId: "req_fixture_01",
    deadline: "2026-01-01T00:01:00.000Z",
    ...fields,
  });
}

export const fixtureRef = (fields: Partial<ResourceRef> = {}): ResourceRef => ({
  kind: "worker",
  alias: "api",
  scopeAlias: "main",
  environment: "development",
  ...fields,
});

/** Provenance of a complete synthetic result. */
export function fixtureProvenance(
  descriptor: Pick<OperationDescriptor, "id" | "version">,
  fields: Partial<Provenance> = {},
): Provenance {
  return {
    operationId: descriptor.id,
    operationVersion: descriptor.version,
    manifestDigest: null,
    evidenceClass: "synthetic",
    observedAt: "2026-01-01T00:00:00.000Z",
    coverage: { complete: true, items: null, pages: null, missing: [] },
    requests: 0,
    providerRequestId: null,
    ...fields,
  };
}

/** An alias directory over a table. Each project sees only its own rows. */
export class FixtureDirectory implements AliasDirectory {
  readonly #rows = new Map<string, { ref: ResourceRef; providerId: string; path: string }>();
  revision = "grant-1";

  /** `path` is the placeholder the provider ID fills, such as `script_name`. */
  add(projectKey: string, ref: ResourceRef, path: string, providerId: string): this {
    this.#rows.set(`${projectKey}/${refKey(ref)}`, { ref, providerId, path });
    return this;
  }

  revokeAll(): void {
    this.#rows.clear();
    this.revision = `${this.revision}+`;
  }

  #row(projectKey: string, ref: ResourceRef) {
    return this.#rows.get(`${projectKey}/${refKey(ref)}`);
  }

  resolve(context: Context, ref: ResourceRef) {
    if (ref.environment !== context.environment) return null;
    const row = this.#row(context.projectKey, ref);
    if (row === undefined) return null;
    const pathIds: Record<string, string> = { [row.path]: row.providerId };
    for (const kind of ["account", "zone"] as const) {
      const scope = this.#row(context.projectKey, { ...ref, kind, alias: ref.scopeAlias });
      if (scope !== undefined) pathIds[scope.path] = scope.providerId;
    }
    return { pathIds, grantRevision: this.revision };
  }

  aliasOf(context: Context, kind: ResourceRef["kind"], scopeAlias: string, providerId: string) {
    for (const [key, { ref, providerId: id }] of this.#rows) {
      if (
        key === `${context.projectKey}/${refKey(ref)}` &&
        id === providerId &&
        ref.kind === kind &&
        ref.scopeAlias === scopeAlias &&
        ref.environment === context.environment
      ) {
        return ref;
      }
    }
    return null;
  }
}

/** Denies until told otherwise, and remembers every question. */
export class FixtureAuthorizer implements Authorizer {
  readonly asked: AuthorizationRequest[] = [];
  rule: (request: AuthorizationRequest) => boolean = () => false;
  policyRevision = "policy-1";
  grantRevision = "grant-1";

  authorize(request: AuthorizationRequest): Promise<AuthorizationDecision> {
    this.asked.push(request);
    const allowed = this.rule(request);
    return Promise.resolve({
      allowed,
      reason: allowed ? "fixture_allows" : "fixture_denies",
      policyRevision: this.policyRevision,
      grantRevision: this.grantRevision,
    });
  }
}

/** Signs with a marker that must never show up in an outcome, event or error. */
export const CREDENTIAL_CANARY = "canary-credential-not-a-secret";

export class FixtureBroker implements CredentialBroker {
  #generation = 1;
  #revoke = new AbortController();
  available = true;
  acquired = 0;

  /** Replaces the credential and cancels work that uses the old one. */
  rotate(): void {
    this.#generation += 1;
    this.#revoke.abort();
    this.#revoke = new AbortController();
  }

  acquire(): Promise<CredentialLease> {
    if (!this.available) {
      return Promise.reject(new ConnectorError("credential_unavailable", "no active credential"));
    }
    this.acquired += 1;
    return Promise.resolve({
      generation: `generation-${this.#generation}`,
      revoked: this.#revoke.signal,
      sign: () => Promise.resolve({ authorization: `Bearer ${CREDENTIAL_CANARY}` }),
    });
  }
}

/** Keeps events in memory. Set `broken` to test that nothing changes without evidence. */
export class FixtureAudit implements AuditSink {
  readonly events: ActivityEvent[] = [];
  broken = false;

  append(event: ActivityEvent) {
    if (this.broken) {
      return Promise.reject(new ConnectorError("audit_unavailable", "fixture log is broken"));
    }
    this.events.push(structuredClone(event));
    const eventId = `evt_${this.events.length}`;
    return Promise.resolve({ eventId, digest: sha256(eventId) });
  }
}
