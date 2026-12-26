import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256, structuredDigest } from "@generatedart/contracts";
import {
  type ActivityEvent,
  type ApprovalBinding,
  type ApprovalUse,
  createContext,
  type Context,
  type HttpRequest,
  type HttpResponse,
  isMutation,
  type OperationDescriptor,
  type JsonObject,
  type MutationCall,
  parseDescriptor,
  type ProposedCall,
  requestDigest,
  type ResourceRef,
} from "../../../src/core/contracts/index.ts";
import { VirtualClock } from "../../../src/core/fixtures/index.ts";
import { OperationManifest } from "../../../src/core/operations/index.ts";
import {
  type Envelope,
  type ProjectGrant,
  type Purpose,
  type ResourceMap,
  signedBytes,
  type TrustedKey,
} from "../../../src/identity/grants/index.ts";
import { API_ROOT } from "../../../src/identity/broker/index.ts";
import {
  type Approval,
  createIdentity,
  type Identity,
  type IdentityOptions,
} from "../../../src/identity/policy/index.ts";

/** Everything here is made up. Tokens and IDs are generated from their names on each run. */
export const id = (name: string) =>
  createHash("sha256").update(`fixture ${name}`).digest("hex").slice(0, 32);
export const token = (name: string) => `fixture-token-${id(`token ${name}`)}`;

export const T0 = Date.parse("2026-12-01T12:00:00.000Z");
export const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();

function makeKey(keyId: string, principalId: string, purposes: Purpose[]) {
  const pair = generateKeyPairSync("ed25519");
  const trusted: TrustedKey = {
    ...{ keyId, principalId, purposes },
    publicKey: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
  const seal = (kind: string, payload: unknown): Envelope => ({
    ...{ payload, keyId },
    signature: sign(null, signedBytes(kind, payload), pair.privateKey).toString("base64"),
  });
  return { trusted, seal };
}
/** The signing side. In use this is an operator's own service, never this package. */
export const keys = {
  issuer: makeKey("issuer", "grant-office", ["resource-map", "project-grant"]),
  operator: makeKey("operator", "rita", ["approval-operator"]),
  owner: makeKey("owner", "olga", ["approval-owner"]),
  stranger: makeKey("stranger", "mallory", ["approval-owner", "project-grant", "resource-map"]),
};

const worker = (
  alias: string,
  script: string,
  environment: ResourceRef["environment"] = "development",
  scopeAlias = "shared",
): ResourceMap["resources"][number] => ({
  ...{ kind: "worker", alias, scopeAlias, environment },
  name: null,
  path: [{ name: "script_name", id: script }],
});
const record = (alias: string, name: string): ResourceMap["resources"][number] => ({
  ...{ kind: "dns_record", alias, scopeAlias: "main-zone", environment: "development" },
  name: null,
  path: [{ name: "dns_record_id", id: id(name) }],
});
const shared = {
  schema: "resource-map/1",
  revision: 1,
  accounts: [{ alias: "shared", id: id("account shared") }],
  zones: [
    { alias: "main-zone", accountAlias: "shared", id: id("zone main"), name: "alpha.example" },
  ],
} as const;
/** `alpha` and `beta` share one account and one zone. `gamma` has its own account. */
export const maps = {
  alpha: {
    ...shared,
    projectKey: "alpha",
    resources: [
      worker("api-dev", "alpha-api-development"),
      worker("jobs-dev", "alpha-jobs-development"),
      worker("api", "alpha-api-production", "production"),
      record("www", "alpha www"),
      {
        // It does not exist yet, so it has no ID.
        ...{ kind: "d1_database", alias: "new-db", scopeAlias: "shared" },
        ...{ environment: "development", name: null, path: [] },
      },
    ],
  },
  beta: {
    ...shared,
    projectKey: "beta",
    // The first has the same name as in alpha, for another thing.
    resources: [worker("api-dev", "beta-api-development"), worker("beta-only", "beta-only")],
  },
  gamma: {
    schema: "resource-map/1",
    projectKey: "gamma",
    revision: 1,
    accounts: [{ alias: "own", id: id("account own") }],
    zones: [],
    resources: [worker("api-dev", "gamma-api-development", "development", "own")],
  },
} satisfies Record<string, ResourceMap>;

const op = (
  fields: Pick<OperationDescriptor, "id" | "method" | "path" | "targetKind" | "risk">,
  permission: string,
): OperationDescriptor =>
  parseDescriptor({
    ...{ version: 1, transport: "rest", dataClass: "configuration", entitlement: null },
    ...{ pagination: { mode: "single", maxPageSize: null }, disabledReason: null },
    ...{ permissionCandidates: [permission], sourceRevision: "0".repeat(40) },
    scope: fields.path?.startsWith("/zones") === true ? "zone" : "account",
    ...fields,
  });
const SCRIPTS = "/accounts/{account_id}/workers/scripts";
const SCRIPT = `${SCRIPTS}/{script_name}`;
export const ops = {
  list: op(
    { id: "workers.scripts.list", method: "GET", path: SCRIPTS, targetKind: null, risk: "READ" },
    "Workers Scripts Read",
  ),
  settings: op(
    {
      ...{ id: "workers.settings.get", method: "GET", path: `${SCRIPT}/settings` },
      ...{ targetKind: "worker", risk: "READ" },
    },
    "Workers Scripts Read",
  ),
  dns: op(
    {
      ...{ id: "dns.records.list", method: "GET", path: "/zones/{zone_id}/dns_records" },
      ...{ targetKind: null, risk: "READ" },
    },
    "DNS Read",
  ),
  update: op(
    {
      ...{ id: "workers.settings.update", method: "PATCH", path: `${SCRIPT}/settings` },
      ...{ targetKind: "worker", risk: "DEV_WRITE" },
    },
    "Workers Scripts Write",
  ),
  createDb: op(
    {
      ...{ id: "d1.databases.create", method: "POST", path: "/accounts/{account_id}/d1/database" },
      ...{ targetKind: "d1_database", risk: "DEV_WRITE" },
    },
    "Workers Scripts Write",
  ),
  remove: op(
    {
      ...{ id: "workers.scripts.delete", method: "DELETE", path: SCRIPT },
      ...{ targetKind: "worker", risk: "DESTRUCTIVE" },
    },
    "Workers Scripts Write",
  ),
  secret: op(
    {
      ...{ id: "workers.secrets.put", method: "PUT", path: `${SCRIPT}/secrets` },
      ...{ targetKind: "worker", risk: "HIGH", dataClass: "secret" },
    },
    "Workers Scripts Write",
  ),
  /** As the planner (#83) declares it. */
  plan: parseDescriptor({
    ...{ id: "change.plan", version: 1, transport: "local", method: null, path: null },
    ...{ scope: "none", targetKind: null, risk: "PLAN", dataClass: "configuration" },
    pagination: { mode: "single", maxPageSize: null },
    ...{ permissionCandidates: [], entitlement: null, sourceRevision: null, disabledReason: null },
  }),
} as const;
const { plan, ...provider } = ops;
const FIELDS: Record<string, string[]> = {
  "workers.settings.update": ["mode", "name"],
  "d1.databases.create": ["name"],
  "workers.secrets.put": ["name"],
};
const OPERATIONS = new OperationManifest(
  Object.values(provider).map((descriptor) => {
    const fields = FIELDS[descriptor.id];
    return {
      descriptor,
      query: { type: "object", additionalProperties: false, required: [], properties: {} },
      ...{ paging: null, itemsAt: "", document: null },
      body: fields === undefined ? null : { contentType: "application/json", fields, fixed: null },
    };
  }),
);

export const TOOLS = ["workers_list", "workers_configure", "workers_delete"];
export function grant(over: Partial<ProjectGrant> = {}): ProjectGrant {
  return {
    schema: "project-grant/1",
    projectKey: "alpha",
    principalId: "model-a",
    role: "session",
    environment: "development",
    accountAlias: "shared",
    accountTarget: true,
    zoneAliases: ["main-zone"],
    resourceAliases: ["api-dev", "jobs-dev", "www", "new-db"],
    allowedToolIds: TOOLS,
    allowedOperationIds: [plan.id, ...OPERATIONS.list().map((e) => e.descriptor.id)],
    issuedAt: at(-60),
    expiresAt: at(7200),
    revision: 1,
    ...over,
  };
}

export const ref = (over: Partial<ResourceRef> = {}): ResourceRef => ({
  ...{ kind: "worker", alias: "api-dev", scopeAlias: "shared", environment: "development" },
  ...over,
});
export const account = (over: Partial<ResourceRef> = {}) =>
  ref({ kind: "account", alias: "shared", ...over });

export const answer = (body: unknown, status = 200): HttpResponse => ({
  status,
  headers: { "cf-ray": "fixture-ray-1" },
  body: (async function* () {
    await Promise.resolve();
    yield Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
  })(),
});
export const verified = (over: Record<string, unknown> = {}) =>
  answer({ success: true, result: { id: id("token id"), status: "active", ...over } });

/** The provider. It counts every request, whoever sent it. */
export class Recorder {
  readonly synthetic: boolean = true;
  readonly requests: HttpRequest[] = [];
  respond: (request: HttpRequest, signal: AbortSignal) => Promise<HttpResponse> = (request) =>
    Promise.resolve(
      request.url.endsWith("/tokens/verify")
        ? verified()
        : answer({ success: true, result: { note: "fine" } }),
    );
  send(request: HttpRequest, signal: AbortSignal): Promise<HttpResponse> {
    this.requests.push(request);
    return this.respond(request, signal);
  }
}

/** What a caller wants to do: one operation on one target. */
export interface Wish {
  readonly descriptor: OperationDescriptor;
  readonly target: ResourceRef;
  readonly body?: string;
  readonly query?: string;
  readonly use?: ApprovalUse | null;
  readonly attempt?: number;
  /** Provider IDs a caller found somewhere, in place of the resolved ones. */
  readonly ids?: Record<string, string>;
  readonly request?: Partial<HttpRequest>;
  /** The body as it was approved, if it holds placeholders. */
  readonly proposed?: JsonObject;
  /** What the caller hands over beside the request. */
  readonly call?: Partial<MutationCall> | null;
}
export type Result = { sent: true; status: number } | { sent: false; reason: string };

const bodyOf = (wish: Wish) => JSON.parse(wish.body ?? "{}") as JsonObject;
export const proposed = (wish: Wish): ProposedCall => ({
  ...{ operationId: wish.descriptor.id, target: wish.target, params: {} },
  ...{ body: wish.proposed ?? bodyOf(wish), files: [] },
});
export const callOf = (wish: Wish): MutationCall | null => {
  const { descriptor, target, use = null, call = {} } = wish;
  if (call === null || use === null || !isMutation(descriptor.risk)) return null;
  return {
    ...{ operationId: descriptor.id, target, body: bodyOf(wish) },
    ...{ approval: use, proposed: proposed(wish), beforeDigest: null },
    ...call,
  };
};

export const readSettings: Wish = { descriptor: ops.settings, target: ref() };
export const configure: Wish = { descriptor: ops.update, target: ref(), body: '{"mode":"fast"}' };
export const remove: Wish = { descriptor: ops.remove, target: ref() };

export class World {
  readonly clock = new VirtualClock(T0);
  readonly http: Recorder;
  readonly options: IdentityOptions;
  readonly vault = new Map<string, string>();
  vaultRead = (key: string): Promise<string> => {
    const found = this.vault.get(key);
    return found === undefined
      ? Promise.reject(new Error("no such token"))
      : Promise.resolve(found);
  };
  planIsCurrent: (context: Context, planDigest: string) => Promise<boolean> = () =>
    Promise.resolve(true);
  readonly identity: Identity;

  constructor({ path = ":memory:", http = new Recorder() } = {}) {
    this.http = http;
    this.options = {
      path,
      http,
      keys: [keys.issuer.trusted, keys.operator.trusted, keys.owner.trusted],
      manifest: OPERATIONS,
      localOperations: [ops.plan],
      vault: { read: (name, generation) => this.vaultRead(`${name}/${generation}`) },
      clock: this.clock,
      planIsCurrent: (context, digest) => this.planIsCurrent(context, digest),
    };
    this.identity = createIdentity(this.options);
  }

  get sent(): number {
    return this.http.requests.length;
  }

  context(over: Partial<Context> = {}): Context {
    return createContext({
      ...{ projectKey: "alpha", principalId: "model-a", environment: "development" },
      ...{ requestId: "request-1", deadline: at(30) },
      ...over,
    });
  }
  ops = (over: Partial<Context> = {}) => this.context({ principalId: "ops-a", ...over });

  load(...grants: ProjectGrant[]): void {
    for (const one of grants) {
      this.identity.grants.loadGrant(keys.issuer.seal("project-grant", one));
    }
  }

  /** Registers, verifies and activates a token, as an operator would. */
  async credential(
    name: string,
    use: "read" | "dev-write" | "high" = "read",
    over: Record<string, unknown> = {},
    generation = 1,
  ): Promise<void> {
    const { broker } = this.identity;
    const projectKey = (over["projectKey"] as string | undefined) ?? "alpha";
    this.vault.set(`${name}/${generation}`, token(`${name}/${generation}`));
    if (generation === 1) {
      broker.register({
        ...{ alias: name, projectKey, environment: "development", accountAlias: "shared", use },
        tokenType: "account",
        permissions:
          use === "read" ? ["Workers Scripts Read", "DNS Read"] : ["Workers Scripts Write"],
        ...over,
      });
    }
    broker.stage(name, generation);
    const context = this.context({ projectKey, principalId: `ops-${projectKey.slice(0, 1)}` });
    const got = await broker.verify(context, name, generation, new AbortController().signal);
    if (got.state !== "verified") throw new Error(got.reasons.join());
    broker.activate(name, generation);
  }

  binding(
    wishes: Wish | readonly Wish[],
    over: Partial<ApprovalBinding> = {},
    principalId = "model-a",
  ): ApprovalBinding {
    const list = [wishes].flat();
    const held = this.identity.grants.view(this.context({ principalId }));
    const [first] = list;
    if (first === undefined) throw new Error("a plan has a step");
    return {
      planDigest: structuredDigest("fixture-plan/v1", list.length),
      ...{ projectKey: "alpha", requestedBy: principalId, environment: "development" },
      risk: first.descriptor.risk,
      steps: list.map((w) => ({
        ...{ operationId: w.descriptor.id, target: w.target },
        requestDigest: requestDigest(proposed(w)),
      })),
      policyRevision: this.identity.policy.revision,
      grantRevision: held?.revision ?? sha256("none"),
      expiresAt: at(1800),
      ...over,
    };
  }

  /** Somebody approves this plan. Returns what the caller then presents. */
  approve(
    wishes: Wish | readonly Wish[],
    over: Partial<ApprovalBinding> = {},
    options: { by?: keyof typeof keys; principalId?: string } & Partial<Approval> = {},
  ): ApprovalUse {
    const { by = "operator", principalId = "model-a", ...more } = options;
    const payload = {
      schema: "change-approval/1",
      approvalRef: `apr_${randomBytes(16).toString("hex")}`,
      binding: this.binding(wishes, over, principalId),
      approvedAt: at(-1),
      ...more,
    };
    const approvalRef = this.identity.approvals.add(keys[by].seal("change-approval", payload));
    return { approvalRef, binding: payload.binding };
  }

  event(context: Context, wish: Wish, over: Partial<ActivityEvent> = {}): ActivityEvent {
    const { projectKey, principalId, environment, requestId } = context;
    return {
      ...{ kind: "result", projectKey, principalId, environment, requestId },
      ...{ operationId: wish.descriptor.id, target: wish.target },
      operationVersion: wish.descriptor.version,
      manifestDigest: wish.descriptor.transport === "local" ? null : OPERATIONS.digest,
      argumentDigest: sha256(wish.body ?? ""),
      policyRevision: this.identity.policy.revision,
      grantRevision: null,
      planDigest: wish.use?.binding.planDigest ?? null,
      approvalRef: wish.use?.approvalRef ?? null,
      ...{ attempt: wish.attempt ?? 1, status: "ok", errorCode: null, providerRequestId: null },
      ...{ beforeDigest: null, afterDigest: null, startedAt: at(0), finishedAt: at(0) },
      evidenceClass: "synthetic",
      ...over,
    };
  }

  url({ descriptor, query }: Wish, ids: Readonly<Record<string, string>>): string {
    const path = (descriptor.path ?? "").replace(/\{(\w+)\}/g, (_, n: string) => ids[n] ?? "none");
    return `${API_ROOT}${path}${query === undefined ? "" : `?${query}`}`;
  }

  /** The request as the transport builds it. */
  request(wish: Wish, ids: Readonly<Record<string, string>>): HttpRequest {
    const type = wish.body === undefined ? {} : { "content-type": "application/json" };
    return {
      ...{ method: wish.descriptor.method ?? "GET", url: this.url(wish, ids) },
      ...{ headers: { accept: "application/json", ...type }, body: wish.body ?? null },
      ...wish.request,
    };
  }

  /**
   * Follows the ports in their order, as the transport and the change lane do. With `ignore`, it
   * goes on whatever policy says, and stops only when it has nothing to send.
   */
  async run(
    context: Context,
    wish: Wish,
    { ignore = false, consume = true, before = () => {} } = {},
  ): Promise<Result> {
    const { grants, policy, log, broker } = this.identity;
    const { descriptor, target, use = null } = wish;
    const attempt = async <T>(work: () => Promise<T>): Promise<T | string> => {
      try {
        return await work();
      } catch (error) {
        return (error as { reason?: string }).reason ?? "threw";
      }
    };
    const reasons: string[] = [];
    const ask = async (decision: Promise<{ allowed: boolean; reason: string }>) => {
      const got = await attempt(() => decision);
      if (typeof got === "string") reasons.push(got);
      else if (!got.allowed) reasons.push(got.reason);
      return reasons.length === 0 || ignore;
    };
    const no = (): Result => ({ sent: false, reason: reasons[0] ?? "?" });

    if (!(await ask(policy.authorize({ context, descriptor, target, approval: use })))) return no();
    const ids = wish.ids ?? grants.resolve(context, target)?.pathIds;
    if (ids === undefined) return { sent: false, reason: "unresolved" };
    if (isMutation(descriptor.risk) && use !== null) {
      if (consume && !(await ask(policy.consume(context, use)))) return no();
      const intent = this.event(context, wish, { kind: "intent", status: "pending" });
      const written = await attempt(() => log.append({ ...intent, finishedAt: null }));
      if (typeof written === "string") {
        reasons.push("intent_not_written");
        if (!ignore) return no();
      }
    }
    const lease = await attempt(() => broker.acquire(context, descriptor));
    if (typeof lease === "string") return { sent: false, reason: reasons[0] ?? lease };
    before();
    const request = this.request(wish, ids);
    const signed = await attempt(() => lease.sign(request, callOf(wish)));
    if (typeof signed === "string") return { sent: false, reason: reasons[0] ?? signed };
    const headers = { ...request.headers, ...signed };
    const { status } = await this.http.send({ ...request, headers }, lease.revoked);
    if (isMutation(descriptor.risk)) await log.append(this.event(context, wish));
    return { sent: true, status };
  }
}

/** Runs `body` with a private file outside the checkout, and removes it. */
export async function withFile(body: (path: string) => Promise<void>): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "cf-identity-"));
  try {
    await body(join(directory, "identity.sqlite"));
  } finally {
    rmSync(directory, { recursive: true });
  }
}

/** Another process on the same file: it shares nothing with the first one but the disk. */
export function resume(first: World, path: string, http = new Recorder()): World {
  const next = new World({ path, http });
  for (const [name, secret] of first.vault) next.vault.set(name, secret);
  return next;
}

/** Maps, grants and tokens for three projects. Ready for reads and changes. */
export async function ready(options?: { path?: string; http?: Recorder }): Promise<World> {
  const world = new World(options);
  for (const map of Object.values(maps)) {
    world.identity.grants.loadMap(keys.issuer.seal("resource-map", map));
  }
  const beta = { projectKey: "beta", resourceAliases: ["api-dev"] };
  const own = { accountAlias: "own", zoneAliases: [], resourceAliases: ["api-dev"] };
  const gamma = { projectKey: "gamma", ...own };
  world.load(
    grant(),
    grant({ principalId: "ops-a", role: "operator" }),
    grant({ ...beta, principalId: "model-b" }),
    grant({ ...beta, principalId: "ops-b", role: "operator" }),
    grant({ ...gamma, principalId: "model-c" }),
    grant({ ...gamma, principalId: "ops-g", role: "operator" }),
  );
  await world.credential("alpha-read");
  await world.credential("alpha-dev", "dev-write");
  await world.credential("alpha-high", "high");
  await world.credential("beta-read", "read", { projectKey: "beta" });
  await world.credential("gamma-read", "read", { projectKey: "gamma", accountAlias: "own" });
  world.http.requests.length = 0;
  return world;
}
