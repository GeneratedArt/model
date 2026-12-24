import { graphqlEntries, signalOperation, type SignalOperation } from "../contracts/index.ts";

/**
 * One row per event, newest first. Address, path, query, user agent, country and rule are not
 * selected, so they never reach this process.
 */
export const SECURITY_QUERIES: Readonly<Record<string, string>> = Object.freeze({
  "signals.security_events.settings":
    "query($zoneTag: string!) { viewer { zones(filter: { zoneTag: $zoneTag }) { settings { dataset: firewallEventsAdaptive { enabled availableFields maxDuration maxPageSize notOlderThan } } } } }",
  "signals.security_events.list":
    "query($zoneTag: string!, $start: Time!, $end: Time!, $limit: uint64!) { viewer { zones(filter: { zoneTag: $zoneTag }) { rows: firewallEventsAdaptive(limit: $limit, orderBy: [datetime_DESC], filter: { datetime_geq: $start, datetime_lt: $end }) { datetime action source } } } }",
});

const security = (id: string): SignalOperation =>
  signalOperation(
    {
      ...{ id, transport: "graphql", method: "POST", path: id, scope: "zone", targetKind: "zone" },
      permissionCandidates: ["Analytics Read"],
      entitlement: "the docs disagree about Free zones",
    },
    "absent",
    "POST /graphql is not in the API schema; the docs name the permission",
  );

export const LOG_OPERATIONS: readonly SignalOperation[] = [
  signalOperation(
    {
      id: "signals.telemetry.query",
      transport: "rest",
      method: "POST",
      path: "/accounts/{account_id}/workers/observability/telemetry/query",
      scope: "account",
      targetKind: "worker",
      dataClass: "content",
      pagination: { mode: "cursor", maxPageSize: 2000 },
      permissionCandidates: ["Workers Observability Read"],
    },
    "conflict",
    "the published schema lists read groups; the connected schema asks for Observability Write",
  ),
  security("signals.security_events.settings"),
  security("signals.security_events.list"),
  signalOperation(
    {
      id: "signals.builds.get",
      transport: "rest",
      method: "GET",
      path: "/accounts/{account_id}/builds/builds/{build_uuid}",
      scope: "account",
      targetKind: "worker_build",
      permissionCandidates: ["Workers CI Read"],
    },
    "conflict",
    "the schema lists Workers CI Read; the guide asks for a user token with Edit",
  ),
  signalOperation(
    {
      id: "signals.build_logs.get",
      transport: "rest",
      method: "GET",
      path: "/accounts/{account_id}/builds/builds/{build_uuid}/logs",
      scope: "account",
      targetKind: "worker_build",
      dataClass: "content",
      pagination: { mode: "cursor", maxPageSize: null },
      permissionCandidates: ["Workers CI Read"],
    },
    "conflict",
    "the schema lists Workers CI Read; the guide asks for a user token with Edit",
  ),
];

/** For the `extra` list of the shared manifest. */
export const SECURITY_ENTRIES = graphqlEntries(LOG_OPERATIONS, SECURITY_QUERIES);
