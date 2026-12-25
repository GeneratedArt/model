import { type Sha256, sha256 } from "@generatedart/contracts";
import type { Context, ResourceRef } from "../../core/contracts/index.ts";
import { fixtureContext, type VirtualClock } from "../../core/fixtures/index.ts";
import type { Allowlist, Rule } from "./allowlist.ts";
import type { AutonomyEvent, AutonomyPorts, Proposal, Signal } from "./controller.ts";
import type { PersonDecision, Revisions } from "./gates.ts";

// A made-up project with one rule. Nothing here leaves the process.

export const TARGET: ResourceRef = {
  ...{ kind: "queue", alias: "jobs", scopeAlias: "main", environment: "preview" },
};
export const REVISIONS: Revisions = {
  toolsDigest: sha256("synthetic tools"),
  policyDigest: sha256("synthetic policy"),
  adapterDigest: sha256("synthetic adapters"),
};
export const OWNER = "human:owner";

const MINUTE = 60_000;
export const syntheticRule = (fields: Partial<Rule> = {}): Rule => ({
  ...{ id: "resume_queue", operationId: "preview.queue.resume", target: TARGET },
  ...{ metric: "queue.backlog", direction: "above", threshold: 100 },
  ...{ maxAgeMs: 5 * MINUTE, cooldownMs: 30 * MINUTE, budget: 3, windowMs: 24 * 60 * MINUTE },
  ...{ postcheck: "backlog_falls", expiresAt: "2026-06-01T00:00:00.000Z" },
  ...fields,
});
export const syntheticAllowlist = (rules: readonly Rule[] = [syntheticRule()]): Allowlist => ({
  ...{ projectKey: "atlas", author: "agent:planner", revisions: REVISIONS, rules },
});
export const person = (principalId: string, fields: Partial<Context> = {}): Context =>
  fixtureContext({ principalId, environment: "preview", ...fields });

/** What the tests turn. Everything is fine at first. */
export class SyntheticWorld {
  readonly events: AutonomyEvent[] = [];
  readonly #clock: VirtualClock;
  readonly applied: string[] = [];
  readonly ran: string[] = [];
  readonly leases = new Set<string>();
  logFails = false;
  revisions = REVISIONS;
  approval: Omit<PersonDecision, "subject"> | null = {
    by: OWNER,
    expiresAt: "2026-06-01T00:00:00.000Z",
  };
  /** What the owner approved. Null means whatever list is asked about. */
  approvedDigest: Sha256 | null = null;
  allowed: unknown = true;
  value: number | null = 500;
  alert: Signal["alert"] = "none";
  ageMs = 0;
  /** Replaces the readings when set. */
  readings: (() => Promise<unknown[]>) | null = null;
  run: () => Promise<"done" | "failed" | "unknown"> = () => Promise.resolve("done");
  seen: "applied" | "not_applied" | "unknown" | null = null;
  postcheck: boolean | null = true;

  constructor(clock: VirtualClock) {
    this.#clock = clock;
  }

  ports(): AutonomyPorts {
    return {
      ...{ projectKey: "atlas", clock: this.#clock, context: person("agent:controller") },
      evidenceClass: "synthetic",
      log: {
        append: (event) => {
          if (this.logFails) return Promise.reject(new Error("full"));
          this.events.push(event);
          return Promise.resolve();
        },
      },
      riskOf: (operationId) =>
        operationId.startsWith("preview.")
          ? "DEV_WRITE"
          : operationId === "zone.delete"
            ? "DESTRUCTIVE"
            : null,
      revisions: () => this.revisions,
      approvalOf: (digest) =>
        Promise.resolve(
          this.approval && { ...this.approval, subject: this.approvedDigest ?? digest },
        ),
      isOwner: ({ principalId }) => principalId === OWNER,
      allows: () => Promise.resolve(this.allowed as boolean),
      signals: (rules) =>
        this.readings?.() ??
        Promise.resolve(
          rules.map(({ metric, target }): Signal => {
            const observedAt = new Date(this.#clock.now() - this.ageMs).toISOString();
            return { metric, target, value: this.value, observedAt, alert: this.alert };
          }),
        ),
      lease: ({ alias }) => {
        if (this.leases.has(alias)) return Promise.resolve(null);
        this.leases.add(alias);
        return Promise.resolve({
          release: () => {
            this.leases.delete(alias);
            return Promise.resolve();
          },
        });
      },
      rehearsal: {
        synthetic: true,
        run: async ({ id }: Proposal) => {
          this.ran.push(id);
          const result = await this.run();
          if (result === "done") this.applied.push(id);
          return result;
        },
        look: ({ id }) =>
          Promise.resolve(this.seen ?? (this.applied.includes(id) ? "applied" : "not_applied")),
        check: () => Promise.resolve(this.postcheck),
      },
    };
  }
}
