/** The synthetic project, deployed as its repository says. Tests change one thing at a time. */
import type { OperationDescriptor } from "@generatedart/cloudflare";
import { ACCOUNT_OPERATIONS } from "@generatedart/cloudflare/inventory/accounts";
import { ADVANCED_OPERATIONS } from "@generatedart/cloudflare/inventory/advanced";
import { namesOf, readSource, type SourceSnapshot } from "@generatedart/cloudflare/inventory/graph";
import { NETWORK_OPERATIONS } from "@generatedart/cloudflare/inventory/network";
import { Inventory, inventoryTools } from "@generatedart/cloudflare/inventory/reconcile";
import { STORAGE_OPERATIONS } from "@generatedart/cloudflare/inventory/storage";
import { WORKER_OPERATIONS } from "@generatedart/cloudflare/inventory/workers";
import {
  ACCOUNT,
  baseRows,
  context,
  D1,
  enable,
  QUEUES,
  type Row,
  SESSIONS,
  single,
  source,
  STATE,
  type TestHost,
  testHost,
  ZONE,
} from "../graph/support.ts";

export const A = `/accounts/${ACCOUNT}`;
export const OPERATIONS: OperationDescriptor[] = enable([
  ...ACCOUNT_OPERATIONS,
  ...WORKER_OPERATIONS,
  ...STORAGE_OPERATIONS,
  ...ADVANCED_OPERATIONS,
  ...NETWORK_OPERATIONS,
]);

const d1 = { type: "d1", name: "DB", database_id: D1 };
const r2 = { type: "r2_bucket", name: "ASSETS", bucket_name: "demo-assets" };
const kv = (name: string, namespace_id: string) => ({ type: "kv_namespace", name, namespace_id });
const queue = (name: string, queue_name: string) => ({ type: "queue", name, queue_name });
export const settings: Record<string, { bindings: object[]; [key: string]: unknown }> = {
  "demo-site": { compatibility_date: "2026-04-21", bindings: [{ type: "assets", name: "ASSETS" }] },
  "demo-api": {
    compatibility_date: "2025-04-01",
    compatibility_flags: ["nodejs_compat"],
    bindings: [
      d1,
      r2,
      kv("SESSIONS", SESSIONS),
      queue("RENDER_QUEUE", "render-jobs"),
      queue("PIN_QUEUE", "ipfs-pin-jobs"),
      { type: "plain_text", name: "SITE_ORIGIN", text: "canary-private-value" },
    ],
  },
  "demo-capture": {
    compatibility_date: "2025-04-01",
    bindings: [
      d1,
      r2,
      { type: "browser", name: "BROWSER" },
      { type: "plain_text", name: "RENDERER_BASE" },
    ],
  },
  "demo-bot": {
    bindings: [queue("PIN_QUEUE", "ipfs-pin-jobs"), { type: "plain_text", name: "API_BASE_URL" }],
  },
  "demo-indexer": { bindings: [d1, kv("INDEXER_STATE", STATE)] },
  "demo-renderer": { bindings: [r2] },
};
export const consumer = {
  type: "worker",
  script_name: "demo-capture",
  dead_letter_queue: "render-jobs-dlq",
  settings: { batch_size: 4, max_retries: 3, max_wait_time_ms: 10_000 },
};
const QUEUE_SETTINGS = { delivery_paused: false, message_retention_period: 345_600 };
export function setQueue(
  h: TestHost,
  index: number,
  consumers: object[],
  producers: object[] = [],
) {
  const id = QUEUES[index] ?? "";
  const counts = { consumers_total_count: consumers.length };
  h.client.answers.set(
    `${A}/queues/${id}`,
    single({ queue_id: id, producers, settings: QUEUE_SETTINGS, ...counts }),
  );
  h.client.answers.set(`${A}/queues/${id}/consumers`, single(consumers));
}
export const setSettings = (h: TestHost, script: string, change: object): void => {
  const path = `${A}/workers/scripts/${script}/settings`;
  h.client.answers.set(path, single({ ...settings[script], ...change }));
};

export interface World {
  host: TestHost;
  inventory: Inventory;
  tools: ReturnType<typeof inventoryTools>;
}
export function world(from: SourceSnapshot = source(), rows: Row[] = baseRows()): World {
  const host = testHost(OPERATIONS, rows);
  const { answers } = host.client;
  answers.set(
    "/zones",
    single([
      { id: ZONE, name: "example.test", account: { id: ACCOUNT }, status: "active", paused: false },
    ]),
  );
  answers.set(
    `${A}/workers/scripts`,
    single([
      ...Object.entries(settings).map(([id, s]) => ({
        id,
        compatibility_date: s["compatibility_date"],
      })),
      { id: "someone-elses-worker" },
    ]),
  );
  for (const script of Object.keys(settings)) {
    setSettings(host, script, {});
    const schedules = script === "demo-indexer" ? [{ cron: "* * * * *" }] : [];
    answers.set(`${A}/workers/scripts/${script}/schedules`, single({ schedules }));
    answers.set(
      `${A}/workers/scripts/${script}/versions`,
      single({ items: [{ id: "v2", number: 2, metadata: { source: "wrangler" } }] }),
    );
    answers.set(
      `${A}/workers/scripts/${script}/deployments`,
      single({
        deployments: [
          {
            id: "d1",
            created_on: "2026-01-01T00:00:00Z",
            strategy: "percentage",
            versions: [{ version_id: "v2", percentage: 100 }],
          },
        ],
      }),
    );
  }
  answers.set(`/zones/${ZONE}/workers/routes`, single([]));
  answers.set(`${A}/workers/domains`, single([]));
  answers.set(`${A}/d1/database`, single([{ uuid: D1, version: "production" }]));
  answers.set(
    `${A}/r2/buckets`,
    single({ buckets: [{ name: "demo-assets" }, { name: "not-ours" }] }),
  );
  answers.set(`${A}/storage/kv/namespaces`, single([{ id: SESSIONS }, { id: STATE }]));
  setQueue(host, 0, [consumer], [{ type: "worker", script: "demo-api" }]);
  setQueue(host, 1, []);
  setQueue(host, 2, [], [{ type: "worker", script: "demo-api" }]);
  const inventory = new Inventory({
    projectKey: "atlas",
    environment: "development",
    configured: readSource(from, namesOf(host.directory, context())),
  });
  return { host, inventory, tools: inventoryTools(inventory) };
}
