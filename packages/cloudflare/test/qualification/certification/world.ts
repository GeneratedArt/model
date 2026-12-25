import { type HttpPort, type OperationClient } from "../../../src/core/contracts/index.ts";
import { MANIFEST } from "../../../src/core/operations/index.ts";
import { CloudflareTransport } from "../../../src/core/transport/index.ts";
import {
  type CertificationPlan,
  type CertificationReport,
  type Decision,
  descriptorDigest,
  type Evidence,
  evidenceDigest,
  planCertification,
  type RealPorts,
  runReal,
  type Scope,
  type TokenFacts,
  type TrialStep,
} from "../../../src/qualification/certification/index.ts";
import { FixtureAudit } from "../../../src/core/fixtures/index.ts";
import {
  accountByAlias,
  connectorClock,
  type JsonObject,
  MockBroker,
  MockCloudflare,
  MockDirectory,
  MockHttpPort,
} from "../../../src/qualification/mock/index.ts";

export const REVISION = "c".repeat(40);
export const BUILDER = "agent:builder";
const API = "https://api.cloudflare.com/client/v4";
const READS = ["zones.list", "dns.records.list", "queues.list", "zones.settings.get"];
const WRITES = ["queues.create", "queues.update", "queues.delete"];
export const pin = (ids: readonly string[]) =>
  ids.map((id) => ({ id, descriptorDigest: descriptorDigest(id) }));
export const permissionsOf = (ids: readonly string[]) => [
  ...new Set(ids.map((id) => MANIFEST.get(id).descriptor.permissionCandidates[0] ?? "")),
];

/** A host with a scope, an owner and an independent source, over the synthetic provider. */
export class World {
  readonly mock = new MockCloudflare();
  readonly clock = connectorClock(this.mock);
  readonly stored: CertificationReport[] = [];
  readonly calls: string[] = [];
  scope: Scope;
  evidence: Evidence;
  owner: Partial<Decision> | null = {};
  token: Partial<TokenFacts> = {};
  revision = REVISION;
  received = 0;
  cost: (sent: number) => number | null = () => 0;
  /** Runs before each request to the network. */
  onSend: (sent: number) => void = () => undefined;
  /** What the connector does instead of its own work. */
  change: (client: OperationClient) => OperationClient = (client) => client;
  synthetic = true;
  /** Whether the token is really checked, or an old answer repeated. */
  checks = true;
  loads = (): Scope => this.scope;
  scopeIds: readonly string[] = [accountByAlias("alpha").id, this.zoneId];

  constructor(mode: Scope["mode"] = "real_read") {
    const records = this.mock.store.listLatest("dns_record", "alpha", this.zoneId);
    this.evidence = {
      ...{ by: "human:witness", source: "Provider's own dashboard, typed by hand" },
      takenAt: "2025-12-31T23:00:00.000Z",
      answers: {
        zones: ["alpha.example.test"],
        // In another order than the provider's, because lists promise none.
        records: records.map(({ document }) => document["name"] ?? null).reverse(),
        queues: ["mint-events", "mint-events-dlq"],
        ssl: "strict",
      },
    };
    const ids = mode === "real_read" ? READS : WRITES;
    const account = { kind: "account", alias: "alpha", scope: "alpha" } as const;
    this.scope = {
      ...{ schemaVersion: 1, scopeRef: "trial.one", mode, projectKey: "atlas" },
      ...{ environment: "development", accounts: ["alpha"], zones: ["alpha-main"] },
      operations: pin(ids),
      grant: { ref: "grant.read", revision: "grant-1", permissions: permissionsOf(ids) },
      window: { from: "2026-01-01T00:00:00.000Z", until: "2026-01-01T01:00:00.000Z" },
      ...{ requestCap: 200, costCap: { micros: 1000, currency: "USD" }, outputRef: "private.one" },
      evidenceDigest: null,
      ...{ samples: [], trials: null },
      ...(mode === "real_read"
        ? {
            samples: [
              ...[{ id: "zones", operationId: "zones.list", target: account }].map((one) => ({
                ...{ ...one, limit: 20, pick: "[].name" },
              })),
              {
                ...{ id: "records", operationId: "dns.records.list", limit: 25, pick: "[].name" },
                target: { kind: "zone", alias: "alpha-main", scope: "alpha-main" },
              },
              {
                ...{ id: "queues", operationId: "queues.list", target: account },
                ...{ limit: 20, pick: "[].queue_name" },
              },
              {
                ...{ id: "ssl", operationId: "zones.settings.get", limit: null, pick: "value" },
                target: { kind: "zone_setting", alias: "ssl", scope: "alpha-main" },
              },
            ],
          }
        : {
            trials: {
              ...{ count: 20, restoreEvidence: `sha256:${"1".repeat(64)}`, disposable: [] },
              steps: {
                ...{ create: ["queues.create"], deploy: ["queues.update"] },
                ...{ rollback: ["queues.update"], cleanup: ["queues.delete"] },
              },
            },
          }),
    };
    if (mode === "real_read") this.seal();
  }

  get zoneId(): string {
    return accountByAlias("alpha").zones.find(({ alias }) => alias === "alpha-main")?.id ?? "";
  }

  /** The witness hands in the evidence, and the scope then names it. */
  seal(): void {
    this.scope = { ...this.scope, evidenceDigest: evidenceDigest(this.evidence) };
  }

  edit(change: Partial<Scope>): this {
    this.scope = { ...this.scope, ...change };
    return this;
  }

  plan(): CertificationPlan {
    return planCertification(this.scope, { revision: REVISION, preparedBy: BUILDER });
  }

  get sent(): number {
    return this.mock.recorder.requests.length;
  }

  #http(guard: (http: HttpPort) => HttpPort): HttpPort {
    const inner = new MockHttpPort(this.mock);
    return guard({
      synthetic: this.synthetic,
      send: (request, signal) => {
        this.onSend(this.sent);
        return inner.send(request, signal);
      },
    });
  }

  ports(): RealPorts {
    // The owner decided on the plan as it was when they saw it.
    let approved: CertificationPlan["digest"] | null = null;
    try {
      approved = this.plan().digest;
    } catch {
      // Nobody can decide on a scope that has no plan.
    }
    return {
      clock: this.clock,
      loadScope: () => Promise.resolve(this.loads()),
      decision: (_digest, purpose) => {
        this.calls.push(`decision:${purpose}`);
        return Promise.resolve(
          this.owner === null || approved === null
            ? null
            : {
                ...{ by: "human:owner", planDigest: approved },
                expiresAt: "2026-01-01T01:00:00.000Z",
                ...this.owner,
              },
        );
      },
      scopeIds: () => Promise.resolve(this.scopeIds),
      evidence: () => Promise.resolve(this.evidence),
      costSoFar: (sent) => Promise.resolve(this.cost(sent)),
      current: () => ({ revision: this.revision, manifestDigest: MANIFEST.digest }),
      store: (_ref, report) => {
        this.stored.push(report);
        return Promise.resolve();
      },
      connect: (scope, guard) => {
        this.calls.push("connect");
        const http = this.#http(guard);
        const directory = new MockDirectory(this.mock, "alpha", ["alpha-main"]);
        const raw = async (
          method: "GET" | "POST" | "PATCH" | "DELETE",
          path: string,
          body?: JsonObject,
        ): Promise<number> => {
          const headers = {
            authorization: this.mock.authorization("alpha-dev"),
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          };
          const text = body === undefined ? null : JSON.stringify(body);
          const { status, body: answer } = await http.send(
            { url: `${API}${path}`, method, headers, body: text },
            new AbortController().signal,
          );
          for await (const part of answer) this.received += part.length;
          return status;
        };
        const client = new CloudflareTransport({
          ...{ manifest: MANIFEST, http, directory, clock: this.clock },
          ...{ audit: new FixtureAudit(), random: this.mock.random },
          broker: new MockBroker(this.mock, "alpha-dev"),
          authorizer: {
            authorize: () =>
              Promise.resolve({
                ...{ allowed: true, reason: "fixture", policyRevision: "policy-1" },
                grantRevision: directory.revision,
              }),
          },
        });
        return Promise.resolve({
          client: this.change(client),
          verifyToken: async () => {
            const { id } = accountByAlias("alpha");
            const status = this.checks ? await raw("GET", `/accounts/${id}/tokens/verify`) : 200;
            return {
              ...{ status: status === 200 ? "active" : "unknown", accountAlias: "alpha" },
              ...{ grantRevision: "grant-1", permissions: scope.grant.permissions },
              ...this.token,
            };
          },
          trial: (step, trial) => this.#trial(step, trial, raw),
        });
      },
    };
  }

  /** A queue that is made, set up, set back and removed. */
  async #trial(
    step: TrialStep,
    trial: number,
    raw: (
      method: "GET" | "POST" | "PATCH" | "DELETE",
      path: string,
      body?: JsonObject,
    ) => Promise<number>,
  ): Promise<"done" | "failed" | "unknown"> {
    this.calls.push(`${step}:${String(trial)}`);
    const base = `/accounts/${accountByAlias("alpha").id}/queues`;
    const name = `cert-${String(trial)}`;
    const found = this.mock.store
      .listLatest("queue", "alpha", "")
      .find(({ document }) => document["queue_name"] === name);
    const path = `${base}/${found?.key ?? "none"}`;
    const settings = (seconds: number) => ({ settings: { message_retention_period: seconds } });
    const status = await {
      create: () => raw("POST", base, { queue_name: name }),
      deploy: () => raw("PATCH", path, settings(3600)),
      rollback: () => raw("PATCH", path, settings(345_600)),
      cleanup: () => raw("DELETE", path),
    }[step]();
    return status < 300 ? "done" : "failed";
  }

  run(signal?: AbortSignal) {
    const { mode, scopeRef } = this.scope;
    return runReal({ mode, scopeRef, preparedBy: BUILDER }, this.ports(), signal);
  }

  async report(signal?: AbortSignal): Promise<CertificationReport> {
    const result = await this.run(signal);
    if ("refused" in result) throw new Error(`refused: ${result.refused}`);
    return result.report;
  }

  async refusal(): Promise<string> {
    const result = await this.run();
    if ("report" in result) throw new Error("it was not refused");
    return result.refused;
  }
}
