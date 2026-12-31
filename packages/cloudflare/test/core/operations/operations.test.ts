import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { ConnectorError, isMutation, type ErrorCode } from "@generatedart/cloudflare";
import { CATALOGUE } from "@generatedart/cloudflare/mcp/registry";
import {
  compareSdk,
  createManifest,
  detectDrift,
  inventory,
  MANIFEST,
  OperationManifest,
  S3_OPERATIONS,
  SELECTIONS,
  UPSTREAM,
  UpstreamDocument,
  type Selection,
} from "@generatedart/cloudflare/core/operations";

const refuses = (code: ErrorCode, run: () => unknown, reason?: RegExp) => {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof ConnectorError, String(error));
    assert.equal(error.code, code);
    if (reason !== undefined) assert.match(error.reason, reason);
    return true;
  });
};

// A small synthetic document in the shape of the provider's.
type Json = Record<string, unknown>;
const REVISION = "b".repeat(40);
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const query = (name: string, schema: unknown, required = false) => ({
  ...{ in: "query", name, required, schema },
});
const answer = (result: unknown, info?: unknown) => ({
  200: {
    description: "text",
    content: {
      "application/json": {
        schema: {
          allOf: [
            ref("envelope"),
            { type: "object", properties: { result, ...(info ? { result_info: info } : {}) } },
          ],
        },
      },
    },
  },
});
const numbered = { type: "object", properties: { page: {}, total_count: {} } };

function spec() {
  const widgets = {
    get: {
      operationId: "widgets-list",
      description: "Lists widgets.",
      "x-api-token-group": ["Widgets Read", "Widgets Write"],
      parameters: [
        query("name", { type: "string" }),
        query("page", { type: "integer" }),
        query("per_page", { type: "integer", maximum: 50 }),
        query("cursor", { type: "string" }),
        query("filter", { type: "array", items: { type: "string" } }),
      ],
      responses: answer({ type: "array", items: ref("widget") }, numbered),
    } as Json,
    post: {
      operationId: "widgets-create",
      "x-api-token-group": ["Widgets Write"],
      requestBody: {
        content: { "application/json": { schema: { oneOf: [ref("widget"), ref("legacy")] } } },
      },
      responses: answer(ref("widget")),
    } as Json,
  };
  return {
    openapi: "3.0.3",
    paths: {
      "/accounts/{account_id}/widgets": widgets,
    } as Record<string, Record<string, Json>>,
    components: {
      schemas: {
        envelope: { type: "object", properties: { result: {}, success: { type: "boolean" } } },
        // Refers to itself.
        widget: { type: "object", properties: { name: { type: "string" }, parent: ref("widget") } },
        legacy: { type: "object", properties: { title: { type: "string" } } },
      } as Record<string, Json>,
    },
  };
}
const PATH = "/accounts/{account_id}/widgets";
const select = (fields: Partial<Selection> = {}): Selection => ({
  ...{ id: "widgets.list", version: 1, method: "GET", path: PATH, risk: "READ" },
  ...{ targetKind: null, dataClass: "metadata", list: true, query: ["name"], bodyFields: [] },
  ...{ maxPageSize: null, maxItems: null },
  ...{ fixedBody: null, anyToken: false, confine: null, disabled: null },
  ...fields,
});
const create = select({
  ...{ id: "widgets.create", method: "POST", risk: "DEV_WRITE", list: false, query: [] },
  bodyFields: ["name"],
});
const BOTH = [select(), create];
const read = (document: unknown) => new UpstreamDocument(JSON.stringify(document));
type Spec = ReturnType<typeof spec>;
const edited = (edit: (document: Spec) => void) => {
  const document = spec();
  edit(document);
  return read(document);
};
const at = (document: Spec, method: string) => {
  const operation = document.paths[PATH]?.[method];
  assert.ok(operation);
  return operation;
};
const pin = read(spec()).pin(REVISION, BOTH);

void test("reads what the provider documents about an operation", () => {
  const operation = pin.operations[`GET ${PATH}`];
  assert.ok(operation);
  assert.deepEqual(operation.permissions, ["Widgets Read", "Widgets Write"]);
  assert.deepEqual(operation.parameters["per_page"]?.schema, { type: "integer", maximum: 50 });
  assert.equal(operation.parameters["filter"]?.schema, null);
  assert.deepEqual(operation.pageInfo, ["result_info.page", "result_info.total_count"]);
  assert.deepEqual(pin.operations[`POST ${PATH}`]?.bodyFields, ["name", "parent", "title"]);
});

void test("a manifest holds only what was selected, and says where it came from", () => {
  const manifest = createManifest(BOTH, pin);
  const { descriptor, paging, query: schema } = manifest.get("widgets.list");
  assert.equal(descriptor.sourceRevision, REVISION);
  assert.deepEqual(descriptor.pagination, { mode: "page", maxPageSize: 50 });
  assert.deepEqual(paging, {
    parameter: "page",
    sizeParameter: "per_page",
    minPageSize: 1,
    nextAt: null,
  });
  assert.deepEqual(Object.keys(schema["properties"] as object), ["name"]);
  assert.deepEqual(manifest.checkQuery("widgets.list", { name: "a" }), { name: "a" });
  for (const bad of [{ page: 2 }, { url: "x" }, { name: 1 }, { name: "x".repeat(501) }, "name"]) {
    refuses("invalid_request", () => manifest.checkQuery("widgets.list", bad));
  }
  refuses("invalid_request", () => manifest.get("widgets.delete"), /unknown/);
  refuses("invalid_request", () => manifest.get("__proto__"), /unknown/);
});

void test("a selection that the schema contradicts does not build", () => {
  for (const [fields, message] of [
    [{ path: `${PATH}/{id}` }, /not in the pinned schema/],
    [{ query: ["nope"] }, /parameter nope/],
    [{ query: ["filter"] }, /parameter filter/],
    [{ list: false }, /comes in pages/],
    [{ bodyFields: ["name"] }, /no field name/],
    [{ anyToken: true }, /does ask for a permission/],
    [{ maxItems: 500 }, /pages the provider sizes/],
  ] as const) {
    assert.throws(() => createManifest([select(fields)], pin), message);
  }
  assert.throws(() => createManifest([{ ...create, bodyFields: ["nope"] }], pin), /no field nope/);
  assert.throws(
    () => createManifest([{ ...create, fixedBody: { name: "x" } }], pin),
    /cannot be set by a caller/,
  );
  const confine = { parameters: [], equals: {}, targetKey: "k", targetId: "i", views: [] };
  assert.throws(() => createManifest([{ ...create, confine }], pin), /nothing to confine/);
  // A write that calls itself a read.
  assert.throws(() => createManifest([{ ...create, risk: "READ" }], pin), /write access/);
  assert.throws(() => createManifest([select(), select()], pin), /used twice/);
});

void test("a reviewer can turn an operation off and fix one of its fields", () => {
  const some = { ...create, bodyFields: ["name"], fixedBody: { title: "x" }, disabled: "why" };
  const manifest = createManifest([select(), some], pin);
  refuses("operation_disabled", () => manifest.get("widgets.create"), /why/);
  assert.deepEqual(manifest.list()[0]?.body?.fixed, { title: "x" });
});

void test("paging that cannot be followed does not build", () => {
  const document = edited((d) => {
    const operation = at(d, "get");
    operation["parameters"] = [query("cursor", { type: "string" })];
  });
  const other = document.pin(REVISION, BOTH);
  assert.throws(() => createManifest([select({ query: [] })], other), /unknown pagination/);
});

void test("a parameter the provider requires must be offered", () => {
  const document = edited((d) => {
    (at(d, "get")["parameters"] as unknown[]).push(query("since", { type: "string" }, true));
  });
  const other = document.pin(REVISION, BOTH);
  assert.throws(() => createManifest([select()], other), /requires since/);
  const manifest = createManifest([select({ query: ["since"] })], other);
  refuses("invalid_request", () => manifest.checkQuery("widgets.list", {}), /required/);
});

void test("an operation without known permissions, or a deprecated one, is off", () => {
  const document = edited((d) => {
    delete at(d, "get")["x-api-token-group"];
    at(d, "post")["deprecated"] = true;
  });
  const manifest = createManifest(BOTH, document.pin(REVISION, BOTH));
  assert.equal(manifest.list().length, 2);
  refuses("operation_disabled", () => manifest.get("widgets.list"), /names no permission/);
  refuses("operation_disabled", () => manifest.checkQuery("widgets.list", {}), /permission/);
  refuses("operation_disabled", () => manifest.get("widgets.create"), /deprecated/);
});

void test("each kind of drift is named and turns only its operation off", () => {
  const GET = `GET ${PATH}`;
  const POST = `POST ${PATH}`;
  const cases: [(document: Spec) => void, Record<string, string[]>][] = [
    [(d) => delete d.paths[PATH]?.["get"], { [GET]: ["missing"] }],
    [(d) => (d.paths = { "/other": { get: {} } }), { [GET]: ["missing"], [POST]: ["missing"] }],
    [(d) => (at(d, "get")["operationId"] = "other"), { [GET]: ["renamed"] }],
    [(d) => (at(d, "get")["deprecated"] = true), { [GET]: ["deprecated"] }],
    [
      (d) => (at(d, "post")["x-api-token-group"] = ["Widgets Write", "Admin"]),
      { [POST]: ["access_expanded"] },
    ],
    [(d) => (at(d, "get")["x-api-token-group"] = ["Widgets Write"]), { [GET]: ["access_reduced"] }],
    [(d) => (at(d, "get")["x-cfPlanAvailability"] = { free: true }), { [GET]: ["plans_changed"] }],
    [
      (d) => (at(d, "get")["parameters"] as unknown[]).pop(),
      { [GET]: ["parameters_changed", "request_changed"] },
    ],
    // Deep inside a shared schema, reached only through references.
    [(d) => (d.components.schemas["legacy"] = { type: "object" }), { [POST]: ["request_changed"] }],
    [
      (d) => (d.components.schemas["envelope"] = { type: "object" }),
      { [GET]: ["response_changed"], [POST]: ["response_changed"] },
    ],
    [
      (d) => (d.paths["/{scope}/{id}/widgets"] = { get: { operationId: "twice" } }),
      { [GET]: ["overlap_changed"] },
    ],
  ];
  for (const [edit, expected] of cases) {
    const drift = detectDrift(pin, edited(edit));
    assert.deepEqual(drift.changed, expected);
    assert.equal(drift.unchanged, 2 - Object.keys(expected).length);
    const manifest = createManifest(BOTH, pin, { drift });
    for (const [key, id] of [
      [GET, "widgets.list"],
      [POST, "widgets.create"],
    ] as const) {
      if (key in expected) refuses("operation_disabled", () => manifest.get(id), /changed/);
      else assert.equal(manifest.get(id).descriptor.id, id);
    }
  }
});

void test("a change in how an answer continues is drift", () => {
  const document = edited((d) => {
    const info = { type: "object", properties: { cursor: { type: "string" } } };
    at(d, "get")["responses"] = answer({ type: "array", items: ref("widget") }, info);
  });
  assert.deepEqual(detectDrift(pin, document).changed, {
    [`GET ${PATH}`]: ["response_changed", "paging_changed"],
  });
});

void test("finds the list inside a result, and single permissions without groups", () => {
  const document = edited((d) => {
    // The envelope is specific about the result too, and the operation refines it.
    d.components.schemas["envelope"] = {
      type: "object",
      properties: { result: { type: "object", properties: { id: {} } } },
    };
    const get = at(d, "get");
    const result = { type: "object", properties: { widgets: { type: "array" }, more: {} } };
    get["responses"] = answer(result, numbered);
    delete get["x-api-token-group"];
    get["x-cfPermissionsRequired"] = { enum: ["com.example.widget.read"] };
  });
  const { itemsAt, descriptor } = createManifest(BOTH, document.pin(REVISION, BOTH)).get(
    "widgets.list",
  );
  assert.equal(itemsAt, "widgets");
  assert.deepEqual(descriptor.permissionCandidates, ["com.example.widget.read"]);
});

void test("prose, examples and new operations are not drift", () => {
  const document = edited((d) => {
    at(d, "get")["description"] = "Other words.";
    (d.components.schemas["widget"] ?? {})["example"] = { name: "x" };
    d.paths["/accounts/{account_id}/new"] = { get: { operationId: "new" } };
  });
  assert.deepEqual(detectDrift(pin, document).changed, {});
});

void test("a property that is called description is not prose", () => {
  const document = edited((d) => {
    const properties = d.components.schemas["legacy"]?.["properties"] as Json;
    properties["description"] = { type: "string" };
  });
  assert.deepEqual(detectDrift(pin, document).changed, { [`POST ${PATH}`]: ["request_changed"] });
});

void test("a drift report about another revision is refused", () => {
  const drift = { ...detectDrift(pin, read(spec())), pinnedRevision: "c".repeat(40) };
  assert.throws(() => createManifest(BOTH, pin, { drift }), /another revision/);
});

void test("documents that cannot be trusted are refused", () => {
  assert.throws(() => read({ swagger: "2.0", paths: { "/a": {} } }), /not an OpenAPI 3/);
  assert.throws(() => read({ openapi: "3.0.3", paths: {} }), /not an OpenAPI 3/);
  assert.throws(() => read(spec()).pin("main", BOTH), /full commit SHA/);
  const outside = edited((d) => {
    d.components.schemas["widget"] = { $ref: "https://example.test/x.json" };
  });
  assert.throws(() => outside.pin(REVISION, BOTH), /leaves the document/);
  const loop = edited((d) => {
    d.components.schemas["widget"] = ref("widget");
  });
  assert.throws(() => loop.pin(REVISION, BOTH), /does not end/);
});

void test("the digest depends on the content and not on the order", () => {
  const { digest } = createManifest(BOTH, pin);
  assert.equal(createManifest([...BOTH].reverse(), pin).digest, digest);
  assert.notEqual(createManifest([select({ version: 2 }), create], pin).digest, digest);
  assert.notEqual(createManifest([select()], pin).digest, digest);
});

// The committed manifest

void test("the committed manifest matches its selections and cannot be changed", () => {
  const entries = MANIFEST.list();
  assert.equal(entries.length, SELECTIONS.length + S3_OPERATIONS.length);
  assert.equal(new OperationManifest(entries).digest, MANIFEST.digest);
  assert.equal(Object.keys(UPSTREAM.operations).length, SELECTIONS.length);
  const [first] = entries;
  assert.throws(() => Object.assign(first?.descriptor ?? {}, { risk: "READ" }), TypeError);
});

void test("only operations whose access is unknown or deprecated are off", () => {
  const off = MANIFEST.list().filter(({ descriptor }) => descriptor.disabledReason !== null);
  assert.deepEqual(
    off.map(({ descriptor }) => descriptor.id),
    [
      ...["accounts.list", "billing.usage.get", "containers.applications.list"],
      ...["r2.lifecycle.get", "r2.lifecycle.update", "telemetry.events.query"],
      ...["workers.builds.get", "workers.builds.list", "workers.builds.logs.list"],
    ],
  );
});

void test("no operation reads stored data or takes SQL, a URL or a credential", () => {
  for (const { descriptor, query: schema, body } of MANIFEST.list()) {
    const inputs = [...Object.keys(schema["properties"] as object), ...(body?.fields ?? [])];
    for (const name of inputs) {
      assert.doesNotMatch(name, /sql|url|token|password|^text$|^key$/i, descriptor.id);
    }
    assert.doesNotMatch(descriptor.path ?? "", /\/(raw|export|import|values|messages)\b/);
    if (descriptor.method === "POST" && !isMutation(descriptor.risk)) {
      const reviewed = ["d1.schema.inspect", "telemetry.events.query", "billing.usage.query"];
      assert.ok(reviewed.includes(descriptor.id), descriptor.id);
      assert.ok(descriptor.permissionCandidates.some((name) => /\bRead$/.test(name)));
    }
  }
});

void test("every change to DNS, routes, access, rules and secrets needs the owner", () => {
  for (const { descriptor } of MANIFEST.list()) {
    if (!isMutation(descriptor.risk)) continue;
    if (
      /^(dns|zones|rulesets|access|api_shield|workers\.(routes|domains|secrets))/.test(
        descriptor.id,
      )
    ) {
      assert.notEqual(descriptor.risk, "DEV_WRITE", descriptor.id);
    }
  }
});

void test("DNS records are read by page number, which comes with a total", () => {
  assert.deepEqual(MANIFEST.get("dns.records.list").paging, {
    ...{ parameter: "page", sizeParameter: "per_page", minPageSize: 1, nextAt: null },
  });
});

void test("a permission has the name that a token carries", () => {
  assert.deepEqual(MANIFEST.get("zones.list").descriptor.permissionCandidates, ["Zone Read"]);
  assert.ok(MANIFEST.get("accounts.get").descriptor.permissionCandidates.length > 0);
});

void test("page sizes stay within what the provider accepts", () => {
  const sizes = (id: string) => {
    const { paging, descriptor } = MANIFEST.get(id);
    return [paging?.minPageSize, descriptor.pagination.maxPageSize];
  };
  assert.deepEqual(sizes("zones.list"), [5, 50]);
  assert.deepEqual(sizes("d1.databases.list"), [10, 10_000]);
  assert.deepEqual(sizes("api_shield.operations.list"), [5, 50]);
  assert.deepEqual(sizes("pages.deployments.list"), [1, 25]);
  // A reviewer cannot overrule a size that the schema names.
  const wrong = BOTH.map((one) => (one.list ? { ...one, maxPageSize: 7 } : one));
  assert.throws(() => createManifest(wrong, pin), /names its own page size/);
});

void test("the fixed D1 query returns the schema and no row", () => {
  const sql = MANIFEST.get("d1.schema.inspect").body?.fixed?.["sql"];
  assert.ok(typeof sql === "string");
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE works (id INTEGER PRIMARY KEY, title TEXT);
    CREATE INDEX by_title ON works (title); CREATE TABLE _cf_KV (k TEXT);
    INSERT INTO works VALUES (1, 'canary-row')`);
  const rows = db
    .prepare(sql)
    .all()
    .map((row) => ({ ...row }));
  db.close();
  assert.ok(!JSON.stringify(rows).includes("canary"));
  assert.deepEqual(
    rows.map((row) => [row["object"], row["kind"], row["column_name"], row["primary_key"]]),
    [
      ["by_title", "index", null, null],
      ["works", "table", "id", 1],
      ["works", "table", "title", 0],
    ],
  );
});

void test("every tool names operations of the manifest, or its gap is listed here", () => {
  const { tools, operations, manifestDigest } = inventory(MANIFEST, CATALOGUE);
  assert.equal(manifestDigest, MANIFEST.digest);
  assert.equal(tools.length, CATALOGUE.length);
  const gaps = tools.filter(({ missing }) => missing.length > 0);
  // Fixed GraphQL queries that the shared manifest does not hold. The tools stay unavailable.
  assert.deepEqual(
    gaps.map(({ id, missing }) => [id, ...missing]),
    [
      ["inspect_security_events", "graphql.security_events"],
      ["inspect_service_health", "graphql.worker_metrics"],
      ["query_security_events", "graphql.security_events"],
      ["query_worker_analytics", "graphql.worker_metrics"],
    ],
  );
  // A tool without operations has to be a local one.
  for (const { id, transportOpIds, localAlgorithm } of CATALOGUE) {
    assert.equal(transportOpIds.length === 0, localAlgorithm !== null, id);
  }
  assert.deepEqual(
    operations.map(({ id }) => id),
    MANIFEST.list().map(({ descriptor }) => descriptor.id),
  );
});

void test("the inventory says what is off, why, and whom it concerns", () => {
  const off = createManifest([select({ disabled: "not reviewed" }), create], pin);
  const tool = (id: string, ...transportOpIds: string[]) => ({
    ...{ id, transportOpIds, localAlgorithm: transportOpIds.length === 0 ? "sum" : null },
  });
  const found = inventory(off, [
    tool("second", "widgets.list", "widgets.create", "widgets.gone"),
    tool("first", "widgets.list"),
    tool("local"),
  ]);
  const { create: creates, list } = Object.fromEntries(
    found.operations.map((one) => [one.id.slice("widgets.".length), one]),
  );
  assert.deepEqual([list?.disabledReason, list?.tools], ["not reviewed", ["first", "second"]]);
  assert.deepEqual([creates?.risk, creates?.tools], ["DEV_WRITE", ["second"]]);
  assert.deepEqual(creates?.permissionCandidates, ["Widgets Write"]);
  assert.deepEqual(found.tools, [
    { id: "first", localAlgorithm: null, missing: [], disabled: ["widgets.list"] },
    { id: "local", localAlgorithm: "sum", missing: [], disabled: [] },
    ...[
      { id: "second", localAlgorithm: null, missing: ["widgets.gone"], disabled: ["widgets.list"] },
    ],
  ]);
});

void test("the comparison with the SDK counts only what its text shows", () => {
  const wanted = (["GET", "POST", "DELETE"] as const).flatMap((method) =>
    ["/accounts/{account_id}/widgets", "/zones/{zone_id}/widgets/{widget_id}"].map((path, i) => ({
      ...{ id: `${method}.${["account", "zone"][i]}`, method, path },
    })),
  );
  const source = [
    "this._client.getAPIList(path`/accounts/${account_id}/widgets`, Page, { query });",
    "this._client.getAPIList(path`/accounts/${a}/widgets`, Page, { body, method: 'post' });",
    "this._client.delete(\n  path`/${accountOrZone}/${accountOrZoneID}/widgets/${id}`, options);",
    "this._client.get(address, options);",
  ].join("\n");
  assert.deepEqual(compareSdk([source], wanted), {
    covered: ["DELETE.zone", "GET.account", "POST.account"],
    absent: ["DELETE.account", "GET.zone", "POST.zone"],
    unread: 1,
  });
});

void test("the transport pin detects GraphQL document and S3 permission drift without enabling either", async () => {
  const { REVIEWED_TRANSPORTS, S3_OPERATIONS, transportDrift } =
    await import("../../../src/core/operations/index.ts");
  const { METRIC_ENTRIES } = await import("../../../src/signals/metrics/index.ts");
  const { SECURITY_ENTRIES } = await import("../../../src/signals/logs/index.ts");
  const pinned = [...S3_OPERATIONS, ...METRIC_ENTRIES, ...SECURITY_ENTRIES];
  assert.ok(
    transportDrift(REVIEWED_TRANSPORTS, pinned).every(({ status }) => status === "matched"),
  );
  const head = S3_OPERATIONS[1]!;
  const metric = METRIC_ENTRIES[0]!;
  const widened = {
    ...head,
    descriptor: { ...head.descriptor, permissionCandidates: ["Unreviewed fixture permission"] },
  };
  assert.ok(metric.document);
  const altered = { ...metric, document: `${metric.document}\n# fixture edit` };
  const output = createManifest([], UPSTREAM, {
    extra: [widened, altered],
    transportPin: REVIEWED_TRANSPORTS,
  });
  for (const { descriptor } of [widened, altered])
    assert.throws(() => output.get(descriptor.id), /differs from its reviewed pin/);
});
