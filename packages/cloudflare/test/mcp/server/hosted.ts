import type { Context, HttpRequest } from "../../../src/core/contracts/index.ts";
import { REVIEW_OPERATIONS } from "../../../src/change/iac/index.ts";
import { PLAN_OPERATION } from "../../../src/change/planner/index.ts";
import type { ResourceMap } from "../../../src/identity/grants/index.ts";
import { EVALUATE, INSPECT } from "../../../src/findings/engine/index.ts";
import { createIdentity } from "../../../src/identity/policy/index.ts";
import {
  Connector,
  connectorPorts,
  HOST_MANIFEST,
  type HostParts,
  type LogEvent,
} from "../../../src/mcp/server/index.ts";
import {
  answer,
  grant,
  id,
  keys,
  maps,
  Recorder,
  verified,
  World,
} from "../../identity/grants/world.ts";

// The real registry, connector, policy, grants, broker, receipts, inventory, signals and
// transport. Only the provider, the vault and the signing keys are fixtures.

export const TOOLS = [
  "get_account",
  "list_workers",
  "get_worker_configuration",
  "get_zone",
  "list_zones",
];
export const OPERATIONS = [
  "accounts.get",
  "workers.scripts.list",
  "zones.get",
  "zones.list",
  "workers.settings.get",
];
export const READS = ["Account Settings Read", "Workers Scripts Read", "Zone Read"];
const at = "2026-01-01T00:00:00Z";

/** What the account holds. Two of the four Workers belong to nobody in this project's grant. */
function provider(request: HttpRequest) {
  const { pathname } = new URL(request.url);
  const path = pathname.replace("/client/v4", "");
  if (path.endsWith("/tokens/verify")) return verified();
  if (path === `/accounts/${id("account shared")}`)
    return answer({
      ...{ success: true, errors: [] },
      result: { id: id("account shared"), name: "Shared", type: "standard", created_on: at },
    });
  if (path === `/accounts/${id("account shared")}/workers/scripts`)
    return answer({
      ...{ success: true, errors: [] },
      result: ["alpha-api-development", "alpha-jobs-development", "beta-only", "unmapped"].map(
        (script) => ({ id: script, created_on: at, modified_on: at }),
      ),
    });
  const zone = {
    ...{ id: id("zone main"), name: "example.test", status: "active", type: "full" },
    ...{ paused: false, created_on: at, account: { id: id("account shared") } },
  };
  if (path === `/zones/${zone.id}`) return answer({ success: true, errors: [], result: zone });
  if (path === "/zones") {
    const foreign = { ...zone, id: id("zone other"), name: "other.test" };
    return answer({
      ...{ success: true, errors: [], result: [zone, foreign] },
      result_info: { page: 1, per_page: 50, count: 2, total_count: 2, total_pages: 1 },
    });
  }
  const setting = /\/settings\/(\w+)$/.exec(path)?.[1];
  if (setting) {
    const value = setting === "ssl" ? "strict" : "1.2";
    return answer({ success: true, errors: [], result: { id: setting, value, modified_on: at } });
  }
  if (path.endsWith("/r2/buckets/alpha-media")) {
    const result = { name: "alpha-media", creation_date: at, storage_class: "Standard" };
    return answer({ success: true, errors: [], result });
  }
  return answer({ success: false, errors: [{ code: 7003, message: "no route" }] }, 404);
}

export const queue = (alias: string, name: string | null, exists = true) => ({
  ...({ kind: "queue", alias, scopeAlias: "shared", environment: "development", name } as const),
  path: exists ? [{ name: "queue_id", id: id(`queue ${alias}`) }] : [],
});

export async function setUp(
  over: Parameters<typeof grant>[0] = {},
  queues: ResourceMap["resources"] = [],
  {
    permissions = READS,
    zones = [],
    ...parts
  }: Partial<
    Pick<
      HostParts,
      "manifest" | "systemOf" | "ownsAccount" | "changes" | "findings" | "configurations"
    > & {
      permissions: string[];
      zones: ResourceMap["zones"];
    }
  > = {},
) {
  const http = new Recorder();
  http.respond = (request) => Promise.resolve(provider(request));
  const world = new World({ http });
  const identity = createIdentity({
    ...{ path: ":memory:", http, clock: world.clock },
    keys: [keys.issuer.trusted],
    manifest: parts.manifest ?? HOST_MANIFEST,
    localOperations: [
      ...(parts.changes ? [PLAN_OPERATION] : []),
      ...(parts.findings ? [INSPECT, EVALUATE] : []),
      ...(parts.configurations ? [REVIEW_OPERATIONS.validate] : []),
    ],
    vault: { read: (name, generation) => world.vaultRead(`${name}/${generation}`) },
    planIsCurrent: () => Promise.resolve(true),
  });
  Object.assign(world, { identity });
  const alpha = {
    ...maps.alpha,
    zones: [...maps.alpha.zones, ...zones],
    resources: [...maps.alpha.resources, ...queues],
  };
  for (const map of [alpha, maps.beta, maps.gamma])
    identity.grants.loadMap(keys.issuer.seal("resource-map", map));
  const allowed = { allowedToolIds: TOOLS, allowedOperationIds: OPERATIONS };
  world.load(
    grant({ ...allowed, ...over }),
    grant({ ...allowed, principalId: "ops-a", role: "operator" }),
  );
  await world.credential("alpha-read", "read", { permissions });
  http.requests.length = 0;
  const logged: LogEvent[] = [];
  const log = (event: LogEvent) => void logged.push(event);
  const connector = new Connector(
    connectorPorts({ ...parts, identity, http, log, clock: world.clock, random: () => 1 }),
  );
  let calls = 0;
  const invoke = (tool: string, input: unknown, context: Partial<Context> = {}) =>
    world.clock.drive(
      connector.invoke(tool, input, world.context({ requestId: `request-${++calls}`, ...context })),
    );
  return { world, identity, http, connector, invoke, logged };
}
