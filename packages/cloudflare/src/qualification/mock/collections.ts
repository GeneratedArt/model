import type { JsonObject } from "./json.ts";

/** Things that need no behaviour of their own: they are only listed, read and replaced. */
export interface Owner {
  readonly alias: string;
  readonly zoneName: string;
  readonly hex: (name: string) => string;
  readonly uuid: (name: string) => string;
  readonly time: (minutes: number) => string;
  /** Beta is smaller, so that a count from the wrong account is noticed. */
  readonly small: boolean;
}

type Make = (owner: Owner, index: number) => JsonObject;

export interface Collection {
  readonly name: string;
  readonly key: string;
  /** How many each account has: alpha, beta. */
  readonly count: readonly [number, number];
  readonly make: Make;
}

const two = (index: number): string => String(index).padStart(2, "0");

const define = (name: string, key: string, count: Collection["count"], make: Make): Collection => ({
  name,
  key,
  count,
  make,
});

const TASKS = ["Text Generation", "Image Classification"];

export const COLLECTIONS: readonly Collection[] = [
  define("access_app", "id", [27, 2], (owner, index) => ({
    id: owner.uuid(`access/${String(index)}`),
    name: `studio-${two(index)}`,
    type: "self_hosted",
    domain: `studio-${two(index)}.${owner.zoneName}`,
    session_duration: "24h",
    created_at: owner.time(900 + index),
  })),
  // The second policy lets everybody in. A reviewer of the configuration should notice.
  define("access_policy", "id", [2, 1], (owner, index) => ({
    id: owner.uuid(`policy/${String(index)}`),
    name: index === 0 ? "Studio members" : "Temporary bypass",
    decision: index === 0 ? "allow" : "bypass",
    include: [
      index === 0 ? { email_domain: { domain: `${owner.alias}.example.test` } } : { everyone: {} },
    ],
    exclude: [],
    require: [],
    precedence: index + 1,
    created_at: owner.time(930 + index),
  })),
  define("access_shared_policy", "id", [1, 1], (owner, index) => ({
    id: owner.uuid(`shared-policy/${String(index)}`),
    name: "Everybody with an address of the house",
    decision: "allow",
    reusable: true,
    include: [{ email_domain: { domain: `${owner.alias}.example.test` } }],
    ...{ exclude: [], require: [], precedence: 1 },
    created_at: owner.time(940 + index),
  })),
  define("ai_gateway", "id", [2, 1], (owner, index) => ({
    id: `captions-${two(index)}`,
    collect_logs: index === 0,
    cache_ttl: 0,
    rate_limiting_limit: index === 0 ? 100 : 0,
    created_at: owner.time(940 + index),
    modified_at: owner.time(941 + index),
  })),
  // Invented names. The real catalogue is the same for every customer.
  define("ai_model", "id", [30, 30], (owner, index) => ({
    id: owner.uuid(`model/${String(index)}`),
    name: `@cf/example/fixture-model-${two(index)}`,
    task: { id: owner.uuid(`task/${String(index % 2)}`), name: TASKS[index % 2] ?? "" },
    source: 1,
  })),
  define("api_operation", "operation_id", [23, 5], (owner, index) => ({
    operation_id: owner.uuid(`operation/${String(index)}`),
    method: index % 3 === 0 ? "POST" : "GET",
    host: `api.${owner.zoneName}`,
    endpoint: `/v1/works/${two(index)}`,
    last_updated: owner.time(950 + index),
  })),
  define("durable_object", "id", [2, 1], (owner, index) => ({
    id: owner.hex(`durable/${String(index)}`),
    name: `gallery-index_Room${String(index)}`,
    class: `Room${String(index)}`,
    script: "gallery-index",
    use_sqlite: index === 0,
  })),
  define("gateway_rule", "id", [3, 1], (owner, index) => ({
    id: owner.uuid(`gateway/${String(index)}`),
    name: `rule-${two(index)}`,
    action: index === 0 ? "block" : "allow",
    enabled: index !== 2,
    filters: ["dns"],
    precedence: index,
    traffic: 'dns.fqdn == "blocked.example.test"',
  })),
  define("health_check", "id", [3, 1], (owner, index) => ({
    id: owner.hex(`health/${String(index)}`),
    name: `check-${two(index)}`,
    address: `host-${two(index)}.${owner.zoneName}`,
    type: "HTTPS",
    status: ["healthy", "unhealthy", "unknown"][index] ?? "unknown",
    failure_reason: index === 1 ? "HTTP 503" : "No failures",
    suspended: false,
    interval: 60,
    retries: 2,
  })),
  define("subscription", "id", [2, 1], (owner, index) => ({
    id: owner.hex(`subscription/${String(index)}`),
    state: "Paid",
    price: index === 0 ? 5 : 20,
    currency: "USD",
    frequency: "monthly",
    rate_plan: { id: index === 0 ? "workers_paid" : "pro", public_name: "Fixture plan" },
  })),
  define("container", "id", [2, 1], (owner, index) => ({
    id: owner.uuid(`container/${String(index)}`),
    name: `render-${two(index)}`,
    instances: index,
    max_instances: 2,
    created_at: owner.time(960 + index),
  })),
  define("permission_group", "id", [4, 4], (_owner, index) => ({
    id: String(index + 1).repeat(32),
    name: ["Workers Scripts Read", "Workers Scripts Write", "D1 Read", "DNS Read"][index] ?? "",
    scopes: [index === 3 ? "com.cloudflare.api.account.zone" : "com.cloudflare.api.account"],
  })),
  define("api_token", "id", [2, 1], (owner, index) => ({
    id: owner.hex(`token/${String(index)}`),
    name: index === 0 ? "connector-read" : "old-admin",
    status: "active",
    issued_on: owner.time(970),
    expires_on: index === 0 ? "2026-02-01T00:00:00.000Z" : null,
    policies: [
      {
        effect: "allow",
        permission_groups: [
          { name: index === 0 ? "Workers Scripts Read" : "Account Settings Write" },
        ],
      },
    ],
  })),
  define("vectorize_index", "name", [2, 1], (owner, index) => ({
    name: `artworks-${two(index)}`,
    description: null,
    config: { dimensions: 768, metric: "cosine" },
    created_on: owner.time(980 + index),
  })),
  define("workflow", "id", [2, 1], (owner, index) => ({
    id: owner.uuid(`workflow/${String(index)}`),
    name: `publish-${two(index)}`,
    class_name: "Publish",
    script_name: "gallery-index",
    created_on: owner.time(985 + index),
    instances: { running: 0, complete: 3, errored: index },
  })),
  define("worker_build", "build_uuid", [26, 2], (owner, index) => ({
    build_uuid: owner.uuid(`build/${String(index)}`),
    status: "stopped",
    build_outcome: index === 3 ? "fail" : "success",
    created_on: owner.time(990 + index),
    build_trigger_metadata: {
      branch: index % 4 === 0 ? "main" : "draft",
      commit_hash: owner.hex(`commit/${String(index)}`).padEnd(40, "0"),
    },
  })),
  define("account_ruleset", "id", [2, 1], (owner, index) => ({
    id: owner.hex(`account-ruleset/${String(index)}`),
    name: `Account rules ${two(index)}`,
    kind: "custom",
    phase: "http_request_firewall_custom",
    version: "1",
    last_updated: owner.time(995),
  })),
];

export const RULES: readonly JsonObject[] = [
  { action: "block", expression: '(http.request.uri.path contains "/admin")', enabled: true },
  { action: "skip", expression: "true", enabled: true, description: "Skips everything after it" },
  { action: "managed_challenge", expression: "(cf.threat_score gt 20)", enabled: false },
];
