import { sha256, type Sha256 } from "@generatedart/contracts";
import {
  HttpFailure,
  type Context,
  type HttpPort,
  type HttpRequest,
  type HttpResponse,
  type ResourceRef,
} from "@generatedart/cloudflare";
import {
  FixtureApprovals,
  FixtureAudit,
  FixtureAuthorizer,
  FixtureBroker,
  FixtureDirectory,
  fixtureContext,
  fixtureRef,
  VirtualClock,
} from "@generatedart/cloudflare/core/fixtures";
import { MANIFEST, type OperationManifest } from "@generatedart/cloudflare/core/operations";
import { CloudflareTransport, requireSignable } from "@generatedart/cloudflare/core/transport";
import {
  parseReceipt,
  approvalUse,
  ChangePlanner,
  PlanExecutor,
  PlanJournal,
  type ChangeKind,
  type JsonObject,
  type StoredPlan,
} from "@generatedart/cloudflare/change/planner";

// A provider that remembers changes, for tests of plans. Everything in it is invented.

export type Handler = (request: {
  readonly match: readonly string[];
  readonly query: URLSearchParams;
  readonly body: never;
  readonly raw: HttpRequest["body"];
}) => unknown;

export type Fault = {
  /** Which request, by a part of `METHOD /path`. */
  readonly on: string;
  readonly skip?: number;
} & (
  | { readonly kind: "status"; readonly status: number }
  /** Never left this machine. */
  | { readonly kind: "unsent" }
  /** Got lost on the way there, or on the way back. */
  | { readonly kind: "lost_before" }
  | { readonly kind: "lost_after" }
  | { readonly kind: "error_after"; readonly status: number }
  | { readonly kind: "run"; readonly run: () => void }
);

export class Refusal extends Error {
  readonly status: number;
  constructor(status: number) {
    super("refused");
    this.status = status;
  }
}

const emptied = (result: unknown): unknown =>
  Array.isArray(result)
    ? []
    : Object.fromEntries(
        Object.entries(result as object).map(([key, value]) => [
          key,
          Array.isArray(value) ? [] : (value as unknown),
        ]),
      );

export class FixtureCloud implements HttpPort {
  synthetic = true;
  readonly routes: readonly (readonly [RegExp, Handler])[];
  readonly requests: HttpRequest[] = [];
  /** Changes that really took effect, as `METHOD /path`. */
  readonly commits: string[] = [];
  /** How many items a list says it has beyond those it returns. */
  gap = 0;
  readonly faults: (Fault & { left?: number })[] = [];

  /** Keys are `METHOD /path` with `*` for one segment. */
  constructor(routes: Readonly<Record<string, Handler>>) {
    this.routes = Object.entries(routes).map(([key, handler]) => [
      new RegExp(`^${key.replaceAll("*", "([^/]+)")}$`),
      handler,
    ]);
  }

  /** Requests that would change something, whether they succeeded or not. */
  get changes(): string[] {
    return this.requests
      .filter(({ method, url }) => method !== "GET" && method !== "HEAD" && !url.endsWith("/query"))
      .map((request) => this.#key(request));
  }

  #key({ method, url }: HttpRequest): string {
    return `${method} ${new URL(url).pathname.replace("/client/v4", "")}`;
  }

  #fault(key: string) {
    for (const fault of this.faults) {
      if (!key.includes(fault.on)) continue;
      fault.left ??= fault.skip ?? 0;
      if (fault.left > 0) fault.left -= 1;
      else {
        this.faults.splice(this.faults.indexOf(fault), 1);
        return fault;
      }
    }
    return null;
  }

  async send(request: HttpRequest): Promise<HttpResponse> {
    this.requests.push(request);
    const key = this.#key(request);
    const fault = this.#fault(key);
    const isChange = this.changes.length > 0 && request.method !== "GET" && !key.endsWith("/query");
    if (fault?.kind === "run") fault.run();
    if (fault?.kind === "unsent") throw new HttpFailure(false);
    if (fault?.kind === "lost_before") throw new HttpFailure(true);
    if (fault?.kind === "status") return this.#answer(fault.status, null);
    let result: unknown;
    try {
      const [, handler] = this.routes.find(([path]) => path.test(key)) ?? [];
      const [path] = this.routes.find(([one]) => one.test(key)) ?? [];
      if (handler === undefined || path === undefined) throw new Error(`no route for ${key}`);
      result = handler({
        match: (path.exec(key) ?? []).slice(1),
        query: new URL(request.url).searchParams,
        body: (typeof request.body === "string" ? JSON.parse(request.body) : null) as never,
        raw: request.body,
      });
    } catch (error) {
      if (error instanceof Refusal) return this.#answer(error.status, null);
      throw error;
    }
    if (isChange) this.commits.push(key);
    // Everything fits on the first page.
    const page = Number(new URL(request.url).searchParams.get("page") ?? 1);
    const total = Array.isArray(result) ? result.length + this.gap : null;
    if (page > 1) result = emptied(result);
    if (fault?.kind === "lost_after") throw new HttpFailure(true);
    if (fault?.kind === "error_after") return this.#answer(fault.status, null);
    return this.#answer(200, result, { page, total });
  }

  #answer(
    status: number,
    result: unknown,
    list: { readonly page: number; readonly total: number | null } = { page: 1, total: null },
  ): HttpResponse {
    const success = status < 400;
    const errors = success ? [] : [{ code: 10_000, message: "canary-message" }];
    const info = Array.isArray(result)
      ? { result_info: { page: list.page, total_count: list.total, count: result.length } }
      : {};
    const text = JSON.stringify({ success, errors, messages: [], result, ...info });
    return {
      ...{ status, headers: { "cf-ray": "ray-1" } },
      body: (async function* () {
        yield await Promise.resolve(Buffer.from(text));
      })(),
    };
  }
}

export const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
export const ZONE_ID = "fedcba9876543210fedcba9876543210";
export const accountRef = fixtureRef({ kind: "account", alias: "main" });
export const zoneRef = fixtureRef({ kind: "zone", alias: "main" });

export interface World {
  readonly cloud: FixtureCloud;
  readonly directory: FixtureDirectory;
}

/** Planner and executor over the real transport and a fixture provider. */
export function setup(
  kinds: readonly ChangeKind[],
  cloud: FixtureCloud,
  options: {
    journal?: string;
    manifest?: OperationManifest;
    manifestDigest?: Sha256;
    planMs?: number;
    environment?: Context["environment"];
  } = {},
) {
  const { environment = "development", manifest = MANIFEST } = options;
  const clock = new VirtualClock();
  const audit = new FixtureAudit();
  const broker = new FixtureBroker();
  const authorizer = new FixtureAuthorizer();
  authorizer.rule = () => true;
  const approvals = new FixtureApprovals();
  const directory = new FixtureDirectory()
    .add("atlas", { ...accountRef, environment }, "account_id", ACCOUNT_ID)
    .add("atlas", { ...zoneRef, environment }, "zone_id", ZONE_ID);
  const client = new CloudflareTransport({
    ...{ manifest, http: cloud, directory, authorizer, broker, audit, clock },
    random: () => 0,
  });
  // Every change in these tests also passes the check of an independent signer.
  broker.onSign = (request, call) => {
    if (call === null) return;
    const now = fixtureContext({ ...{ environment, projectKey: "atlas" } });
    requireSignable({ request, call, context: now, manifest, directory });
  };
  const journal = new PlanJournal(options.journal ?? ":memory:");
  const planner = new ChangePlanner({
    ...{ kinds, client, directory, authorizer, manifest, journal, clock },
    ...(options.planMs === undefined ? {} : { planMs: options.planMs }),
  });
  const files = new Map<string, Uint8Array>();
  const artifacts = {
    get: (digest: string) => {
      const bytes = files.get(digest);
      if (bytes === undefined) throw new Error("no such artifact");
      return bytes;
    },
    put: (text: string) => {
      const digest = sha256(text);
      files.set(digest, Buffer.from(text));
      return digest;
    },
    files,
  };
  const executor = new PlanExecutor({
    ...{ planner, mutations: client, approvals, directory, journal, artifacts, audit, clock },
    manifestDigest: options.manifestDigest ?? manifest.digest,
  });

  let requests = 0;
  /** A new request with a full minute to its deadline. */
  const context = (fields: Partial<Context> = {}) =>
    fixtureContext({
      ...{ environment, requestId: `req_fixture_${String((requests += 1)).padStart(4, "0")}` },
      deadline: new Date(clock.now() + 60_000).toISOString(),
      ...fields,
    });
  const plan = async (changeKind: string, target: ResourceRef, desiredSpec: JsonObject) => {
    const { baselineRef } = await clock.drive(planner.baseline(context(), changeKind, target));
    const intent = { changeKind, target, desiredSpec, baselineRef, findingRef: null };
    return clock.drive(planner.plan(context(), intent));
  };
  /** Asks without looking at the target first, for requests that are refused before that. */
  const ask = (changeKind: string, target: ResourceRef, desiredSpec: JsonObject) => {
    const intent = { changeKind, target, desiredSpec, baselineRef: null, findingRef: null };
    return clock.drive(planner.plan(context(), intent));
  };
  const approve = ({ ref, plan: { ...content } }: StoredPlan, name = `apr_${ref}`) => {
    approvals.allow(approvalUse(content, name));
    return { planRef: ref, approvalRef: name };
  };
  // Every receipt that a test sees also has to fit the published schema.
  const run = async (stored: StoredPlan, fields: Partial<Context> = {}) =>
    parseReceipt(await clock.drive(executor.execute(context(fields), approve(stored))));
  const reconcile = async (ref: string) =>
    parseReceipt(await clock.drive(executor.reconcile(context(), ref)));
  const recover = async (ref: string) => clock.drive(planner.planRecovery(context(), ref));
  return {
    ...{ cloud, clock, audit, broker, authorizer, approvals, directory, client, journal },
    ...{ planner, executor, artifacts, context, plan, ask, approve, run, reconcile, recover },
  };
}
