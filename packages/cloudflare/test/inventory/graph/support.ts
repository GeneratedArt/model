/**
 * A synthetic provider with two accounts, and a project that may see part of one of them. Every
 * name and ID is made up. The scripted client keeps to the rules of
 * the real transport, which `reconcile/transport.test.ts` uses.
 */
import assert from "node:assert/strict";
import {
  type AuthorizationRequest,
  compileSchema,
  ConnectorError,
  type Context,
  CursorSealer,
  type ErrorCode,
  fail,
  partial,
  type OperationCall,
  type OperationClient,
  type OperationDescriptor,
  type Outcome,
  refKey,
  type ResourceKind,
  type ResourceRef,
  succeed,
} from "@generatedart/cloudflare";
import {
  fixtureContext,
  FixtureAuthorizer,
  VirtualClock,
} from "@generatedart/cloudflare/core/fixtures";
import { MANIFEST } from "@generatedart/cloudflare/core/operations";
import type {
  InventoryDirectory,
  InventoryHost,
  SourceSnapshot,
} from "@generatedart/cloudflare/inventory/graph";

export const REVISION = "a".repeat(40);
export const ACCOUNT = "acc00000000000000000000000000001";
export const SIBLING = "acc00000000000000000000000000002";
export const ZONE = "20000000000000000000000000000001";
export const D1 = "11111111-aaaa-4aaa-8aaa-000000000001";
export const SESSIONS = "aaaa0000000000000000000000000001";
export const STATE = "aaaa0000000000000000000000000002";
export const QUEUES = ["c1", "c2", "c3"].map((end) => `cccc00000000000000000000000000${end}`);

export interface Row {
  ref: ResourceRef;
  /** The placeholder in a path that `id` fills. */
  path: string;
  id: string;
  name?: string;
  /** For a zone, the account that holds it. */
  holder?: string;
  more?: Record<string, string>;
}
const PATHS: Partial<Record<ResourceKind, string>> = {
  account: "account_id",
  zone: "zone_id",
  worker: "script_name",
  pages_project: "project_name",
  d1_database: "database_id",
  kv_namespace: "namespace_id",
  r2_bucket: "bucket_name",
  queue: "queue_id",
  dns_record: "dns_record_id",
  ruleset: "ruleset_id",
  access_app: "app_id",
  zone_setting: "setting_id",
  worker_build: "external_script_id",
};
export const row = (
  kind: ResourceKind,
  alias: string,
  id: string,
  more: Partial<Omit<Row, "ref">> & { scope?: string } = {},
): Row => {
  const { scope = "main", ...rest } = more;
  const isScope = kind === "account" || kind === "zone";
  return {
    ref: { kind, alias, scopeAlias: isScope ? alias : scope, environment: "development" },
    ...(kind === "zone" ? { holder: scope } : {}),
    path: PATHS[kind] ?? "id",
    id,
    ...rest,
  };
};

export const baseRows = (): Row[] => [
  row("account", "main", ACCOUNT),
  row("zone", "site-zone", ZONE, { name: "example.test" }),
  row("worker", "site", "demo-site"),
  row("worker", "api", "demo-api"),
  row("worker_build", "api-builds", "7a90000000000000000000000000a001", {
    more: { script_name: "demo-api" },
  }),
  row("worker", "capture", "demo-capture"),
  row("worker", "bot", "demo-bot"),
  row("worker", "indexer", "demo-indexer"),
  row("worker", "renderer", "demo-renderer"),
  row("d1_database", "catalogue", D1),
  row("kv_namespace", "sessions", SESSIONS),
  row("kv_namespace", "indexer-state", STATE),
  row("r2_bucket", "assets", "demo-assets"),
  row("queue", "render-jobs", QUEUES[0] ?? "", { name: "render-jobs" }),
  row("queue", "render-dlq", QUEUES[1] ?? "", { name: "render-jobs-dlq" }),
  row("queue", "pin-jobs", QUEUES[2] ?? "", { name: "ipfs-pin-jobs" }),
];

export class TestDirectory implements InventoryDirectory {
  rows: Row[];
  revision = "grant-1";
  readonly #project: string;
  constructor(rows: Row[], project = "atlas") {
    this.rows = rows;
    this.#project = project;
  }
  #mine(context: Context): Row[] {
    return context.projectKey === this.#project
      ? this.rows.filter((r) => r.ref.environment === context.environment)
      : [];
  }
  #find(context: Context, ref: ResourceRef): Row | undefined {
    return this.#mine(context).find((r) => refKey(r.ref) === refKey(ref));
  }
  resolve(context: Context, ref: ResourceRef) {
    const pathIds: Record<string, string> = {};
    let at = this.#find(context, ref);
    if (at === undefined) return null;
    while (at !== undefined) {
      Object.assign(pathIds, { [at.path]: at.id }, at.more);
      const scope: string = at.holder ?? at.ref.scopeAlias;
      if (at.ref.kind === "account") break;
      at = this.#mine(context).find(
        (r) => (r.ref.kind === "account" || r.ref.kind === "zone") && r.ref.alias === scope,
      );
    }
    return { pathIds, grantRevision: this.revision };
  }
  aliasOf(context: Context, kind: ResourceKind, scopeAlias: string, id: string) {
    return this.#one(context, kind, scopeAlias, (r) => r.id === id);
  }
  aliasOfName(context: Context, kind: ResourceKind, scopeAlias: string, name: string) {
    return this.#one(context, kind, scopeAlias, (r) => r.name === name);
  }
  #one(context: Context, kind: ResourceKind, scope: string, test: (row: Row) => boolean) {
    const found = this.#mine(context).filter(
      (r) => r.ref.kind === kind && (r.holder ?? r.ref.scopeAlias) === scope && test(r),
    );
    return found.length === 1 ? (found[0]?.ref ?? null) : null;
  }
  granted(context: Context, kind: ResourceKind, scopeAlias: string | null) {
    return this.#mine(context)
      .filter((r) => scopeAlias === null || (r.holder ?? r.ref.scopeAlias) === scopeAlias)
      .map((r) => r.ref)
      .filter((r) => r.kind === kind);
  }
}

/** `cut` marks an answer that stops early, as the transport does when a later page fails. */
export type Page = { result: unknown; cut?: boolean } | { error: ErrorCode };
type Answer = Page[] | ((call: OperationCall, path: string) => Page[]);

/** Answers from a table of paths. A path nobody scripted is `not_found`. */
export class ScriptedClient implements OperationClient {
  readonly answers = new Map<string, Answer>();
  readonly sent: { path: string; call: OperationCall }[] = [];
  /** Runs before each answer, to change the world in the middle of a call. */
  before: () => void = () => undefined;
  onProvenance: Partial<Outcome<unknown>["provenance"]> = {};
  readonly #host: {
    directory: TestDirectory;
    clock: VirtualClock;
    operations: InventoryHost["operations"];
  };
  constructor(host: {
    directory: TestDirectory;
    clock: VirtualClock;
    operations: InventoryHost["operations"];
  }) {
    this.#host = host;
  }
  read<T>(context: Context, call: OperationCall): Promise<Outcome<T>> {
    const { directory, clock, operations } = this.#host;
    const operation = operations.get(call.operationId);
    const ids = directory.resolve(context, call.target)?.pathIds;
    if (operation?.path == null || ids === undefined)
      throw new Error("the adapter skipped a check");
    const path = operation.path.replace(/\{([a-z_]+)\}/g, (_, name: string) => {
      const value = ids[name];
      if (value === undefined) throw new Error(`nothing fills ${name}`);
      return value;
    });
    // The same rules as the transport. Breaking one is a bug in the adapter, not an answer.
    const isList = operation.pagination.mode !== "single";
    const entry = MANIFEST.list().find(({ descriptor }) => descriptor.id === operation.id);
    if (!isList && (call.limit ?? call.cursor) !== undefined) throw new Error("no pages here");
    if (isList && !(call.limit !== undefined && call.limit <= 100)) throw new Error("no limit");
    const scope = operation.scope === "none" ? "account" : operation.scope;
    const kind = operation.targetKind ?? scope;
    if (call.target.kind !== kind) throw new Error(`the target is no ${kind}`);
    if (entry === undefined) assert.equal(call.params, undefined);
    else compileSchema(entry.query)(call.params ?? {});
    const itemsAt = isList ? (entry?.itemsAt ?? "") : "";
    const items = (result: unknown) =>
      itemsAt === "" ? result : (result as Record<string, unknown>)[itemsAt];
    this.sent.push({ path, call });
    this.before();
    const script = this.answers.get(path);
    const pages = typeof script === "function" ? script(call, path) : script;
    const index = call.cursor === undefined ? 0 : Number(call.cursor.slice(5));
    const page: Page = pages?.[index] ?? { error: "not_found" };
    const more = pages !== undefined && index + 1 < pages.length;
    const provenance = {
      operationId: call.operationId,
      operationVersion: 1,
      manifestDigest: "sha256:manifest",
      evidenceClass: "synthetic" as const,
      observedAt: new Date(clock.now()).toISOString(),
      coverage: { complete: !("error" in page), items: null, pages: null, missing: [] },
      requests: 1,
      providerRequestId: `ray-${this.sent.length}`,
      ...this.onProvenance,
    };
    return Promise.resolve(
      "error" in page
        ? fail(
            new ConnectorError(page.error, "scripted", page.error === "rate_limited" ? 2000 : null),
            provenance,
          )
        : page.cut === true
          ? partial(
              items(page.result) as T,
              {
                ...provenance,
                coverage: { ...provenance.coverage, complete: false, missing: ["later pages"] },
              },
              "cut",
            )
          : succeed(items(page.result) as T, provenance, more ? `page-${index + 1}` : null),
    );
  }
}

export interface TestHost extends InventoryHost {
  client: ScriptedClient;
  directory: TestDirectory;
  authorizer: FixtureAuthorizer;
  clock: VirtualClock;
}
export function testHost(operations: readonly OperationDescriptor[], rows = baseRows()): TestHost {
  const directory = new TestDirectory(rows);
  const clock = new VirtualClock();
  const authorizer = new FixtureAuthorizer();
  authorizer.rule = ({ descriptor }: AuthorizationRequest) => descriptor.risk === "READ";
  const shared = { directory, clock, operations: new Map(operations.map((o) => [o.id, o])) };
  return {
    ...shared,
    authorizer,
    cursors: new CursorSealer({ key: new Uint8Array(32).fill(7) }),
    client: new ScriptedClient(shared),
  };
}
export const context = (fields: Partial<Context> = {}): Context => fixtureContext(fields);

/** Turns everything on, as if a reviewer had settled each open question. */
export const enable = (operations: readonly OperationDescriptor[]): OperationDescriptor[] =>
  operations.map((o) => ({ ...o, disabledReason: null }));

/** Splits items into provider pages. */
export const pages = (items: unknown[], size: number): Page[] =>
  Array.from({ length: Math.max(1, Math.ceil(items.length / size)) }, (_, i) => ({
    result: items.slice(i * size, (i + 1) * size),
  }));
export const single = (result: unknown): Page[] => [{ result }];

/** A repository shaped like the website. */
export const files = (): SourceSnapshot["files"] => [
  {
    path: "wrangler.jsonc",
    text: `{
      // the static site
      "name": "demo-site", "compatibility_date": "2026-04-21",
      "assets": { "directory": "site/_site", "not_found_handling": "404-page" },
    }`,
  },
  {
    path: "app/astro.config.mjs",
    text: 'import cloudflare from "@astrojs/cloudflare";\nexport default { adapter: cloudflare() };\n',
  },
  {
    path: "scripts/sync-d1-to-jekyll.mjs",
    text: "fetch(`https://api.cloudflare.com/client/v4/accounts/${A}/d1/database/${D}/query`)",
  },
  {
    path: "workers/api/wrangler.toml",
    text: `
name = "demo-api"
compatibility_date = "2025-04-01"
compatibility_flags = ["nodejs_compat"]
[vars]
SITE_ORIGIN = "https://art.example.test"
[[d1_databases]]
binding = "DB"
database_name = "demo"
database_id = "${D1}"
[[kv_namespaces]]
binding = "SESSIONS"
id = "${SESSIONS}"
[[r2_buckets]]
binding = "ASSETS"
bucket_name = "demo-assets"
[[queues.producers]]
binding = "RENDER_QUEUE"
queue = "render-jobs"
[[queues.producers]]
binding = "PIN_QUEUE"
queue = "ipfs-pin-jobs"
[env.production]
vars = { ENVIRONMENT = "production" }
routes = [
  { pattern = "api.example.test/*", zone_name = "example.test" }
]
`,
  },
  {
    path: "workers/capture/wrangler.toml",
    text: `
name = "demo-capture"
compatibility_date = "2025-04-01"
[vars]
RENDERER_BASE = "https://renderer.example.test"
[[r2_buckets]]
binding = "ASSETS"
bucket_name = "demo-assets"
[[d1_databases]]
binding = "DB"
database_name = "demo"
database_id = "${D1}"
[browser]
binding = "BROWSER"
[[queues.consumers]]
queue = "render-jobs"
max_batch_size = 4
max_batch_timeout = 10
max_retries = 3
dead_letter_queue = "render-jobs-dlq"
[env.production]
vars = { ENVIRONMENT = "production" }
`,
  },
  {
    path: "workers/github-bot/wrangler.toml",
    text: `
name = "demo-bot"
[vars]
API_BASE_URL = "https://api.example.test"
[[queues.producers]]
binding = "PIN_QUEUE"
queue = "ipfs-pin-jobs"
`,
  },
  {
    path: "workers/indexer/wrangler.toml",
    text: `
name = "demo-indexer"
[[d1_databases]]
binding = "DB"
database_name = "demo"
database_id = "${D1}"
[[kv_namespaces]]
binding = "INDEXER_STATE"
id = "${STATE}"
[triggers]
crons = ["* * * * *"]
`,
  },
  {
    path: "workers/renderer/wrangler.toml",
    text: `
name = "demo-renderer"
[[r2_buckets]]
binding = "ASSETS"
bucket_name = "demo-assets"
[env.production]
routes = [{ pattern = "renderer.example.test/*", zone_name = "example.test" }]
`,
  },
];

export const source = (
  over: Partial<SourceSnapshot> & { edit?: (path: string, text: string) => string } = {},
): SourceSnapshot => {
  const { edit, ...rest } = over;
  const listed = rest.files ?? files();
  return {
    repository: "Example/website",
    revision: REVISION,
    evidenceClass: "synthetic",
    wranglerEnvironment: null,
    ...rest,
    files: edit ? listed.map((f) => ({ path: f.path, text: edit(f.path, f.text) })) : listed,
  };
};
