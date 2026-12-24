import { sha256 } from "@generatedart/contracts";
import {
  type Clock,
  type Outcome,
  parseDescriptor,
  succeed,
  type OperationDescriptor,
} from "../../core/contracts/index.ts";
import { FixtureAudit } from "../../core/fixtures/index.ts";
import { type Adapter, CATALOGUE, type GrantView, Registry } from "../registry/index.ts";
import { Connector, type ConnectorPorts } from "./connector.ts";
import type { Log } from "./log.ts";
import { runProcess } from "./process.ts";
import type { Session } from "./stdio.ts";

// A complete server over made-up data, for tests and for trying a client. It has no credential,
// no transport and no way to be given either.

/** The two projects it knows. The name is the only thing a launch can choose. */
export const SESSIONS: Readonly<Record<string, Session>> = {
  atlas: { projectKey: "atlas", principalId: "agent:synthetic-atlas", environment: "development" },
  borealis: {
    projectKey: "borealis",
    principalId: "agent:synthetic-borealis",
    environment: "development",
  },
};

const GRANTS: Readonly<Record<string, { tools: string[]; aliases: string[] }>> = {
  atlas: {
    tools: ["get_account", "inspect_queue", "query_queue_metrics", "get_zone"],
    aliases: ["main", "jobs", "jobs-dead"],
  },
  borealis: { tools: ["get_account"], aliases: ["north"] },
};

const operation = (id: string): OperationDescriptor =>
  parseDescriptor({
    ...{ id, version: 1, transport: "rest", method: "GET", path: `/synthetic/${id}` },
    ...{ scope: "account", targetKind: null, risk: "READ", dataClass: "metadata" },
    pagination: { mode: "single", maxPageSize: null },
    permissionCandidates: ["Synthetic Read"],
    ...{ entitlement: null, sourceRevision: "0".repeat(40), disabledReason: null },
  });

const OPERATIONS = new Map(
  ["accounts.get", "queues.get", "queues.consumers.list", "graphql.queue_metrics"].map((id) => [
    id,
    operation(id),
  ]),
);

export function syntheticPorts(clock: Clock, log: Log): ConnectorPorts {
  const at = new Date(clock.now()).toISOString();
  const answer = (id: string, data: unknown, requests: number): Outcome<unknown> =>
    succeed(data, {
      ...{ operationId: `tool.${id}`, operationVersion: 1 },
      ...{ manifestDigest: null, evidenceClass: "synthetic", observedAt: at },
      coverage: { complete: true, items: null, pages: null, missing: [] },
      ...{ requests, providerRequestId: null },
    });
  const summary = (alias: string, kind: string) => ({
    ...{ alias, kind, name: `Synthetic ${kind}` },
    ...{ state: "observed", observedAt: at },
  });
  const adapters: Readonly<Record<string, Adapter>> = {
    get_account: async ({ input }) =>
      answer("get_account", summary(input["accountAlias"] as string, "account"), 1),
    inspect_queue: async ({ input }) =>
      answer(
        "inspect_queue",
        {
          ...summary(input["queueAlias"] as string, "queue"),
          deadLetterAlias: "jobs-dead",
          consumers: [],
        },
        2,
      ),
    query_queue_metrics: async ({ input }) =>
      answer(
        "query_queue_metrics",
        {
          window: input["window"],
          series: (input["metricNames"] as string[]).map((metric) => ({
            metric,
            unit: "messages",
            sampling: null,
            points: [
              { start: at, value: 12 },
              { start: at, value: null },
            ],
          })),
        },
        1,
      ),
  };
  const expiresAt = new Date(clock.now() + 8 * 3_600_000).toISOString();
  const grantOf = (projectKey: string): GrantView | null => {
    const session = SESSIONS[projectKey];
    const tools = GRANTS[projectKey]?.tools;
    if (!session || !tools) return null;
    return { ...session, allowedToolIds: new Set(tools), expiresAt, revision: "synthetic-1" };
  };
  return {
    registry: new Registry(CATALOGUE, {
      digest: sha256("synthetic manifest 1"),
      get: (id) => OPERATIONS.get(id),
    }),
    ...{ clock, log, evidenceClass: "synthetic", audit: new FixtureAudit() },
    grant: ({ projectKey }) => grantOf(projectKey),
    authorize: async ({ context, aliases }) => {
      const known = GRANTS[context.projectKey]?.aliases ?? [];
      const allowed = aliases.every((alias) => known.includes(alias));
      return {
        allowed,
        reason: allowed ? "alias_granted" : "alias_not_granted",
        ...{ policyRevision: "synthetic-1", grantRevision: "synthetic-1" },
      };
    },
    adapterFor: (id) => (Object.hasOwn(adapters, id) ? adapters[id] : undefined),
  };
}

if (import.meta.main) {
  await runProcess(({ clock, log }) => {
    const [name = "", ...rest] = process.argv.slice(2);
    const session = Object.hasOwn(SESSIONS, name) ? SESSIONS[name] : undefined;
    if (!session || rest.length > 0) throw new Error("name one synthetic session");
    return { session, connector: new Connector(syntheticPorts(clock, log)) };
  });
}
