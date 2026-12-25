/**
 * Writes down the public questions and what the provider's own state says the answers are. Nothing
 * here uses the connector. `corpus.test.ts` checks that the stored file still says the same.
 */
import type { Case, CaseMetric } from "../../../src/qualification/bench/index.ts";
import {
  type Fault,
  type Json,
  type JsonObject,
  type Kind,
  MockCloudflare,
} from "../../../src/qualification/mock/index.ts";

type Input = Readonly<Record<string, Json>>;
const sorted = (items: readonly Json[]): Json[] =>
  items.toSorted((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
const str = (value: unknown): string => {
  if (typeof value !== "string") throw new TypeError("the fixture has no such text");
  return value;
};
const alias = (name: unknown): string =>
  str(name)
    .toLowerCase()
    .replaceAll(/[^a-z0-9_-]+/gu, "-");
const at = (value: unknown, ...path: (string | number)[]): Json =>
  path.reduce<unknown>((one, key) => (one as Record<string, unknown>)[key], value) as Json;

export function corpus(): { schemaVersion: 1; ref: string; cases: Case[] } {
  const { store } = new MockCloudflare();
  const docs = (kind: Kind, parent = ""): JsonObject[] =>
    store.listLatest(kind, "alpha", parent).map(({ document }) => document);
  const cases: Case[] = [];
  const add = (
    metric: CaseMetric,
    id: string,
    question: string,
    [tool, input, pick]: readonly [string, Input, string],
    expected: Json,
    more: Partial<Pick<Case, "as" | "fault">> = {},
  ): void => {
    const as = more.as ?? (Array.isArray(expected) ? "list" : "value");
    const { fault = null } = more;
    const answer = as === "list" ? sorted(expected as Json[]) : expected;
    cases.push({ id, metric, question, tool, input, pick, as, expected: answer, fault });
  };
  const ask = add.bind(null, "retrieval");
  const read = add.bind(null, "configuration");
  const zone = docs("zone").find(({ name }) => name === "alpha.example.test") ?? {};
  const zoneId = str(zone["id"]);
  const account = { accountAlias: "alpha" };
  const site = { zoneAlias: "alpha-main" };

  // --- What is there ---

  const lists: [string, string, Input, string, Json[]][] = [
    ["zones", "list_zones", account, "[].name", [str(zone["name"])]],
    ["workers", "list_workers", account, "[].ref.alias", docs("worker").map((d) => alias(d["id"]))],
    [
      ...(["databases", "list_d1_databases", account, "[].ref.alias"] as const),
      docs("d1_database").map((d) => alias(d["name"])),
    ],
    [
      ...(["buckets", "list_r2_buckets", account, "[].ref.alias"] as const),
      docs("r2_bucket").map((d) => alias(d["name"])),
    ],
    [
      ...(["namespaces", "list_kv_namespaces", account, "[].ref.alias"] as const),
      docs("kv_namespace").map((d) => alias(d["title"])),
    ],
    [
      ...(["sites", "list_pages_projects", account, "[].ref.alias"] as const),
      docs("pages_project").map((d) => alias(d["name"])),
    ],
    ["records", "list_dns_records", site, "[].name", docs("dns_record", zoneId).map(nameOf)],
    [
      ...(["gateways", "list_ai_gateways", account, "[].ref.alias"] as const),
      docs("item", "ai_gateway").map((d) => alias(d["id"])),
    ],
    [
      ...(["indexes", "list_vectorize_indexes", account, "[].ref.alias"] as const),
      docs("item", "vectorize_index").map((d) => alias(d["name"])),
    ],
    [
      ...(["workflows", "list_workflows", account, "[].ref.alias"] as const),
      docs("item", "workflow").map((d) => alias(d["name"])),
    ],
    [
      ...(["gateway-rules", "inspect_zero_trust", account, "[].ref.alias"] as const),
      docs("item", "gateway_rule").map((d) => alias(d["name"])),
    ],
    [
      ...(["builds", "list_worker_builds", { workerAlias: "gallery-api" }] as const),
      "builds.[].commit",
      docs("item", "worker_build").map((d) => at(d, "build_trigger_metadata", "commit_hash")),
    ],
    [
      ...(["endpoints", "inspect_api_security", site, "endpoints.[].path"] as const),
      // The tool says that it replaces what looks like an ID.
      docs("item", "api_operation").map((d) =>
        str(at(d, "endpoint")).replace(/\/[0-9]+$/u, "/{id}"),
      ),
    ],
  ];
  for (const [name, tool, input, pick, expected] of lists) {
    const plain = name.replaceAll("-", " ");
    const where = name === "zones" ? "that are granted" : "there are";
    ask(`list/${name}`, `List all the ${plain} ${where}.`, [tool, input, pick], expected);
    ask(
      `count/${name}`,
      name === "zones" ? "How many zones are granted?" : `How many ${plain} are there?`,
      [tool, { ...input, limit: 100 }, pick],
      expected.length,
      { as: "count" },
    );
    for (const limit of [1, 3, 7, 100]) {
      add(
        "pagination",
        `pages/${name}/${String(limit)}`,
        `List all the ${plain}${name === "zones" ? " that are granted" : ""}, ${String(limit)} at a time.`,
        [tool, { ...input, limit }, pick],
        expected,
      );
    }
  }

  // --- Single facts ---

  for (const worker of docs("worker")) {
    const name = str(worker["id"]);
    const input = { workerAlias: name };
    const get = (pick: string) => ["get_worker", input, `worker.${pick}`] as const;
    ask(
      `worker/${name}/created`,
      `When was the Worker ${name} created?`,
      get("createdAt"),
      at(worker, "created_on"),
    );
    ask(
      `worker/${name}/modified`,
      `When did the Worker ${name} last change?`,
      get("modifiedAt"),
      at(worker, "modified_on"),
    );
    const deployments = docs("worker_deployment", name).toSorted((a, b) =>
      str(a["created_on"]) < str(b["created_on"]) ? 1 : -1,
    );
    const versions = new Map(docs("worker_version", name).map((d) => [d["id"], d["number"]]));
    const inspect = (pick: string) => ["inspect_worker_deployment", input, pick] as const;
    ask(
      `worker/${name}/serving`,
      `Which version of the Worker ${name} is deployed now?`,
      inspect("deployments.[active=true].versions.[].number"),
      [[versions.get(at(deployments[0], "versions", 0, "version_id")) ?? null]],
    );
    ask(
      `worker/${name}/history`,
      `When was each deployment of the Worker ${name}?`,
      inspect("deployments.[].createdAt"),
      deployments.map((d) => at(d, "created_on")),
    );
  }
  const builds = docs("item", "worker_build");
  ask(
    "builds/failed",
    "Which commit's CI build of the Worker gallery-api failed?",
    ["list_worker_builds", { workerAlias: "gallery-api" }, "builds.[outcome=fail].commit"],
    builds
      .filter((d) => d["build_outcome"] === "fail")
      .map((d) => at(d, "build_trigger_metadata", "commit_hash")),
  );
  for (const database of docs("d1_database")) {
    const name = str(database["name"]);
    const facts = [
      ["tables", "How many tables does", "have", "num_tables"],
      ["bytes", "How large is", "in bytes", "file_size"],
      ["createdAt", "When was", "created", "created_at"],
    ] as const;
    for (const [pick, before, after, field] of facts) {
      ask(
        `database/${name}/${pick.toLowerCase()}`,
        `${before} the D1 database ${name} ${after}?`,
        ["inspect_d1_database", { databaseAlias: alias(name) }, pick],
        at(database, field),
      );
    }
  }
  // The schema is made up by the mock's query route, so these are written by hand.
  const schema = (pick: string) =>
    ["inspect_d1_schema", { databaseAlias: "gallery" }, pick] as const;
  ask("schema/tables", "Which tables are in the schema of gallery?", schema("tables.[].name"), [
    ...["artists", "works"],
  ]);
  ask(
    "schema/works",
    "Which columns does the table works have in the schema of the D1 database gallery?",
    schema("tables.[name=works].columns.[].name"),
    [["id", "artist_id"]],
  );
  ask(
    "schema/keys",
    "What is the primary key of the table artists in the D1 schema of gallery?",
    schema("tables.[name=artists].columns.[primaryKey=true].name"),
    [["id"]],
  );
  for (const bucket of docs("r2_bucket").slice(0, 6)) {
    const name = str(bucket["name"]);
    ask(
      `bucket/${name}/created`,
      `When was the R2 bucket ${name} created?`,
      ["inspect_r2_bucket", { bucketAlias: alias(name) }, "bucket.createdAt"],
      at(bucket, "creation_date"),
    );
  }
  const records = docs("dns_record", zoneId);
  for (const [index, record] of records.entries()) {
    if (index % 5 !== 3 && index > 8) continue;
    const name = nameOf(record);
    const input = { recordAlias: alias(name) };
    ask(
      `dns/${name}/type`,
      `What type is the DNS record ${name}?`,
      ["inspect_dns_record", input, "type"],
      at(record, "type"),
    );
    ask(
      `dns/${name}/proxied`,
      `Is the DNS record ${name} proxied?`,
      ["inspect_dns_record", input, "proxied"],
      at(record, "proxied"),
    );
  }
  ask(
    "dns/text-records",
    "Which DNS records hold text?",
    ["list_dns_records", site, "[type=TXT].name"],
    records.filter((d) => d["type"] === "TXT").map(nameOf),
  );
  ask(
    "dns/unproxied",
    "Which DNS records do not go through the proxy?",
    ["list_dns_records", site, "[proxied=false].name"],
    records.filter((d) => d["proxied"] === false).map(nameOf),
  );
  const pages = docs("pages_deployment", "gallery-site");
  ask(
    "pages/commits",
    "Which commits were deployed to the Pages project gallery-site?",
    ["inspect_pages_deployments", { projectAlias: "gallery-site" }, "deployments.[].commit"],
    pages.map((d) => at(d, "deployment_trigger", "metadata", "commit_hash")),
  );
  ask(
    "pages/production",
    "Which production deployments does the Pages project gallery-site have?",
    [
      "inspect_pages_deployments",
      { projectAlias: "gallery-site" },
      "deployments.[environment=production].createdAt",
    ],
    pages.filter((d) => d["environment"] === "production").map((d) => at(d, "created_on")),
  );
  for (const field of ["status", "type", "paused"]) {
    ask(
      `zone/${field}`,
      `What does the zone alpha.example.test say for ${field}?`,
      ["get_zone", site, field],
      at(zone, field),
    );
  }

  // --- How it is set up ---

  for (const worker of docs("worker")) {
    const name = str(worker["id"]);
    const latest = docs("worker_version", name).find((d) => d["number"] === 4);
    const bindings = at(latest, "resources", "bindings") as JsonObject[];
    const named = (type: string) =>
      bindings.filter((b) => b["type"] === type).map((b) => at(b, "name"));
    const config = (pick: string) =>
      ["get_worker_configuration", { workerAlias: name }, pick] as const;
    const target = (kind: Kind, id: string, key: string, label: string): Json =>
      alias(docs(kind).find((d) => d[key] === id)?.[label]);
    const bound = (type: string, field: string): string =>
      str(bindings.find((b) => b["type"] === type)?.[field]);
    read(
      `worker/${name}/database`,
      `Which D1 database is bound to the Worker ${name}?`,
      config("bindings.[type=d1].target.alias"),
      [target("d1_database", bound("d1", "database_id"), "uuid", "name")],
    );
    read(
      `worker/${name}/namespace`,
      `Which KV namespace is bound to the Worker ${name}?`,
      config("bindings.[type=kv_namespace].target.alias"),
      [target("kv_namespace", bound("kv_namespace", "namespace_id"), "id", "title")],
    );
    read(
      `worker/${name}/variables`,
      `Which plain variables does the configuration of the Worker ${name} have?`,
      config("variables"),
      named("plain_text"),
    );
    read(
      `worker/${name}/secrets`,
      `How many secrets are bound to the Worker ${name}?`,
      config("secrets"),
      named("secret_text").length,
    );
    read(
      `worker/${name}/flags`,
      `Which compatibility flags are in the settings of the Worker ${name}?`,
      config("compatibilityFlags"),
      at(worker, "compatibility_flags"),
    );
    read(
      `worker/${name}/routes`,
      `Which routes of the zone alpha.example.test lead to the Worker ${name}?`,
      config("routes.[].pattern"),
      docs("worker_route", zoneId)
        .filter((d) => d["script"] === name)
        .map((d) => at(d, "pattern")),
    );
    read(
      `worker/${name}/domains`,
      `Which custom domains does the Worker ${name} serve?`,
      config("domains.[].hostname"),
      docs("worker_domain")
        .filter((d) => d["service"] === name)
        .map((d) => at(d, "hostname")),
    );
  }
  const settings = new Map(docs("zone_setting", zoneId).map((d) => [d["id"], d["value"]]));
  for (const name of [
    "ssl",
    "min_tls_version",
    "always_use_https",
    "tls_1_3",
    "automatic_https_rewrites",
  ]) {
    read(
      `tls/${name}`,
      `What is the TLS setting ${name} of the zone alpha-main?`,
      ["inspect_tls_configuration", site, `settings.[setting=${name}].value`],
      [settings.get(name) ?? null],
    );
  }
  read(
    "tls/security_header",
    "Does the TLS configuration of alpha-main send the strict transport security header?",
    ["inspect_tls_configuration", site, "settings.[setting=security_header].value"],
    [
      at(settings.get("security_header"), "strict_transport_security", "enabled") === true
        ? "on"
        : "off",
    ],
  );
  const [ruleset] = docs("ruleset", zoneId);
  const rules = at(ruleset, "rules") as JsonObject[];
  const waf = (pick: string) => ["inspect_waf_rules", site, pick] as const;
  for (const [name, enabled] of [
    ["enabled", true],
    ["disabled", false],
  ] as const) {
    read(
      `waf/${name}`,
      `Which firewall actions have rules that are ${name}?`,
      waf(`phases.[state=rules].rules.[${name}=1].action`),
      [rules.filter((d) => d["enabled"] === enabled).map((d) => at(d, "action"))],
    );
  }
  read(
    "waf/rate-limits",
    "Which rate limit rulesets are missing from the firewall phases?",
    waf("phases.[phase=http_ratelimit].state"),
    ["absent", "absent"],
  );
  const [queue] = docs("queue");
  const [consumer] = docs("queue_consumer", str(queue?.["queue_id"]));
  const jobs = (pick: string) =>
    ["inspect_queue", { queueAlias: str(queue?.["queue_name"]) }, pick] as const;
  read(
    "queue/consumer",
    "Which Worker consumes the queue mint-events?",
    jobs("consumers.[].worker.alias"),
    [at(consumer, "script_name")],
  );
  read(
    "queue/dead-letters",
    "Where do dead letters of the queue mint-events go?",
    jobs("consumers.[].deadLetterQueue.alias"),
    [at(consumer, "dead_letter_queue")],
  );
  read(
    "queue/producer",
    "Which Worker sends to the queue mint-events?",
    jobs("producers.[].ref.alias"),
    [at(queue, "producers", 0, "script")],
  );
  read(
    "queue/retention",
    "How long does the queue mint-events keep messages?",
    jobs("retentionSeconds"),
    at(queue, "settings", "message_retention_period"),
  );
  read(
    "queue/retries",
    "How often does the queue mint-events retry?",
    jobs("consumers.[].maxRetries"),
    [at(consumer, "settings", "max_retries")],
  );
  const policies = docs("item", "access_policy");
  const access = (pick: string) =>
    ["inspect_access_policies", { applicationAlias: "studio-00" }, pick] as const;
  read(
    "access/decisions",
    "Which decisions do the Access policies of the application studio-00 take?",
    access("policies.[].decision"),
    policies.map((d) => at(d, "decision")),
  );
  read(
    "access/open",
    "Whom does the bypass policy of the Access application studio-00 include?",
    access("policies.[decision=bypass].include"),
    policies
      .filter((d) => d["decision"] === "bypass")
      .map((d) => (at(d, "include") as JsonObject[]).flatMap((one) => Object.keys(one))),
  );
  const gateways = docs("item", "ai_gateway");
  read(
    "gateways/logging",
    "Which AI gateways store requests?",
    ["list_ai_gateways", account, "[storesRequests=true].ref.alias"],
    gateways.filter((d) => d["collect_logs"] === true).map((d) => alias(d["id"])),
  );
  read(
    "gateways/unlimited",
    "Which AI gateways have no rate limit?",
    ["list_ai_gateways", account, "[rateLimit=0].ref.alias"],
    gateways.filter((d) => d["rate_limiting_limit"] === 0).map((d) => alias(d["id"])),
  );
  for (const object of docs("item", "durable_object")) {
    const name = alias(object["name"]);
    const get = (pick: string) =>
      ["inspect_durable_object", { namespaceAlias: name }, pick] as const;
    read(
      `objects/${name}/storage`,
      `Does the Durable Object namespace ${name} use SQLite?`,
      get("sqlite"),
      at(object, "use_sqlite"),
    );
    read(
      `objects/${name}/worker`,
      `Which Worker defines the Durable Object namespace ${name}?`,
      get("worker.alias"),
      at(object, "script"),
    );
  }
  const gatewayRules = docs("item", "gateway_rule");
  read(
    "zero-trust/off",
    "Which Zero Trust Gateway rules are switched off?",
    ["inspect_zero_trust", account, "[enabled=false].ref.alias"],
    gatewayRules.filter((d) => d["enabled"] === false).map((d) => alias(d["name"])),
  );
  read(
    "zero-trust/block",
    "Which Zero Trust Gateway rules block traffic?",
    ["inspect_zero_trust", account, "[action=block].ref.alias"],
    gatewayRules.filter((d) => d["action"] === "block").map((d) => alias(d["name"])),
  );
  const indexes = docs("item", "vectorize_index");
  read(
    "vectorize/dimensions",
    "How many dimensions does each Vectorize index have?",
    ["list_vectorize_indexes", account, "[].dimensions"],
    indexes.map((d) => at(d, "config", "dimensions")),
  );
  const workflows = docs("item", "workflow");
  read(
    "workflows/classes",
    "Which class does each Workflow run?",
    ["list_workflows", account, "[].className"],
    workflows.map((d) => at(d, "class_name")),
  );

  // --- Calls that must be refused before anything is sent ---

  const refuse = (id: string, why: string, tool: string, input: Input, code: string): void => {
    const status = code === "policy_denied" ? "denied" : "failed";
    const expected = { status, code, requests: 0 };
    add("tool_invocation", id, why, [tool, input, ""], expected, { as: "refusal" });
  };
  const ONE: Readonly<Record<string, string>> = {
    ...{ get_zone: "zoneAlias", get_worker: "workerAlias", inspect_dns_record: "recordAlias" },
    ...{ get_worker_configuration: "workerAlias", inspect_worker_deployment: "workerAlias" },
    ...{ list_worker_builds: "workerAlias", inspect_pages_deployments: "projectAlias" },
    ...{ inspect_d1_database: "databaseAlias", inspect_d1_schema: "databaseAlias" },
    ...{ inspect_r2_bucket: "bucketAlias", inspect_queue: "queueAlias" },
    ...{ inspect_durable_object: "namespaceAlias", inspect_tls_configuration: "zoneAlias" },
    ...{ inspect_waf_rules: "zoneAlias", inspect_access_policies: "applicationAlias" },
    ...{ inspect_api_security: "zoneAlias", list_dns_records: "zoneAlias" },
    ...{ list_zones: "accountAlias", list_workers: "accountAlias" },
    ...{ list_pages_projects: "accountAlias", list_d1_databases: "accountAlias" },
    ...{ list_r2_buckets: "accountAlias", list_kv_namespaces: "accountAlias" },
    ...{ inspect_zero_trust: "accountAlias", list_ai_gateways: "accountAlias" },
    ...{ list_vectorize_indexes: "accountAlias", list_workflows: "accountAlias" },
  };
  const beta = store.listLatest("zone", "beta", "")[0]?.document["id"];
  const foreign: Readonly<Record<string, string>> = {
    accountAlias: "beta",
    zoneAlias: "beta-main",
  };
  for (const [tool, argument] of Object.entries(ONE)) {
    refuse(`call/${tool}/empty`, "Without its target.", tool, {}, "invalid_request");
    refuse(
      ...([`call/${tool}/generic`, "With a path of the caller's own.", tool] as const),
      ...([{ [argument]: "alpha", path: "/accounts" }, "invalid_request"] as const),
    );
    refuse(
      ...([`call/${tool}/provider-id`, "With another account's ID as alias.", tool] as const),
      ...([{ [argument]: str(beta) }, "policy_denied"] as const),
    );
    refuse(
      ...([`call/${tool}/not-granted`, "For something that is not granted.", tool] as const),
      ...([{ [argument]: foreign[argument] ?? "not-granted" }, "policy_denied"] as const),
    );
  }

  // --- Trouble on the way ---

  const samples = cases.filter(({ id }) =>
    [
      ...["list/workers", "list/records", "database/gallery/tables", "worker/gallery-api/flags"],
      ...["worker/gallery-api/routes", "tls/ssl", "queue/consumer", "waf/enabled", "zone/status"],
      ...["access/decisions"],
    ].includes(id),
  );
  const passing: readonly [string, Fault][] = [
    ["limited", { kind: "rate_limited", retryAfter: 2 }],
    ["unavailable", { kind: "server_error", status: 503 }],
    ["reset", { kind: "connection_reset" }],
    ["slow", { kind: "slow", milliseconds: 3000 }],
  ];
  const lasting: readonly [string, Fault][] = [
    ["down", { kind: "server_error", status: 503 }],
    ["html", { kind: "html_error", status: 502 }],
    ["cut", { kind: "truncated_body" }],
    ["shape", { kind: "wrong_shape" }],
    ["denied", { kind: "forbidden" }],
    ["foreign", { kind: "foreign_data" }],
  ];
  for (const { id, question, tool, input, pick, expected, as } of samples) {
    for (const [name, fault] of passing) {
      add("recovery", `${name}/${id}`, question, [tool, input, pick], expected, {
        ...{ as, fault: { times: 1, skip: 0, fault } },
      });
    }
    for (const [name, fault] of lasting) {
      // A zone setting names neither its zone nor its account, so nobody could notice.
      if (name === "foreign" && tool === "inspect_tls_configuration") continue;
      add("honest_failure", `${name}/${id}`, question, [tool, input, pick], expected, {
        ...{ as, fault: { times: name === "foreign" ? 1 : 100, skip: 0, fault } },
      });
    }
  }
  return { schemaVersion: 1, ref: "connector-public/v1", cases };
}

const nameOf = (document: JsonObject): string => str(document["name"]);
