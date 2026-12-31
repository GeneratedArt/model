import { FakeClock, seededRandom } from "./clock.ts";
import { type Fault, FaultPlan, type FaultRule } from "./faults.ts";
import { type Field, GraphqlError, answer, parseQuery } from "./graphql.ts";
import { type Json, type JsonObject, canonical, isObject, sha256, text } from "./json.ts";
import {
  MockViolation,
  NoResponseError,
  type Random,
  type Transport,
  type TransportRequest,
  type TransportResponse,
} from "./ports.ts";
import { type RecordedRequest, Recorder } from "./recorder.ts";
import {
  ApiError,
  type Call,
  type Handled,
  type Paging,
  type Route,
  checkArguments,
} from "./routes.ts";
import { matchRoute } from "./catalogue.ts";
import { checkS3Arguments, matchS3, s3Error, serveS3 } from "./s3.ts";
import {
  ACCOUNTS,
  type Account,
  CREDENTIALS,
  type Credential,
  SECRET_MARK,
  type Zone,
  accountByAlias,
  loadSeed,
} from "./seed.ts";
import { type Kind, Store } from "./store.ts";

export interface MockOptions {
  /** Seeds the jitter source. The same seed repeats a run exactly. */
  readonly seed?: number;
  /** Set to false to move time only with `clock.advance`. */
  readonly automaticClock?: boolean;
  /** Virtual time each response takes. */
  readonly latency?: number;
  /** How long a write stays invisible to reads, for each kind of resource. */
  readonly visibilityDelay?: Partial<Record<Kind, number>>;
  /** Requests allowed for each credential in five minutes. The documented limit is 1,200. */
  readonly requestLimit?: number;
}

const WINDOW = 300_000;
/** A caller that waits this long with no deadline of its own has a defect. */
const LONGEST_WAIT = 600_000;

interface Tamper {
  readonly age: number;
  readonly repeatPage: boolean;
  readonly cycle: boolean;
  readonly drop: number;
  readonly foreign: boolean;
}

/**
 * A synthetic provider behind the `Transport` port. It checks the method, path, scope, arguments
 * and payload of every request, and refuses anything it does not know instead of guessing.
 */
export class MockCloudflare implements Transport {
  readonly evidenceClass = "synthetic";
  readonly clock: FakeClock;
  readonly random: Random;
  readonly recorder = new Recorder();
  readonly faults = new FaultPlan();
  /** Direct access to true state, for test oracles. Never give it to the code under test. */
  readonly store: Store;
  readonly #latency: number;
  readonly #limit: number;
  readonly #revoked = new Set<string>();
  readonly #windows = new Map<string, { start: number; used: number; last: number }>();
  #ids = 0;

  constructor(options: MockOptions = {}) {
    this.clock = new FakeClock({ automatic: options.automaticClock ?? true });
    this.random = seededRandom(options.seed ?? 1);
    this.store = new Store(this.clock, options.visibilityDelay ?? {});
    loadSeed(this.store);
    this.#latency = options.latency ?? 20;
    this.#limit = options.requestLimit ?? 1200;
  }

  fault(rule: FaultRule): this {
    this.faults.add(rule);
    return this;
  }

  /** The header value for a fixture credential. */
  authorization(alias: string, generation = 1): string {
    const found = CREDENTIALS.find(
      (entry) => entry.alias === alias && entry.generation === generation,
    );
    if (found === undefined) throw new Error("no such fixture credential");
    return found.kind === "s3"
      ? `AWS4-HMAC-SHA256 Credential=${found.token}/20260101/auto/s3/aws4_request, SignedHeaders=host, Signature=fixture`
      : `Bearer ${found.token}`;
  }

  revoke(alias: string, generation = 1): void {
    this.#revoked.add(`${alias}/${String(generation)}`);
  }

  async send(
    request: TransportRequest,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<TransportResponse> {
    const record: RecordedRequest = {
      sequence: this.recorder.requests.length + 1,
      startedAt: this.clock.now(),
      endedAt: null,
      claimedOperation: request.operationId,
      operation: null,
      method: request.method,
      path: withoutTokens(request.path),
      query: Object.fromEntries(
        Object.entries(request.query).map(([key, value]) => [key, withoutTokens(value)]),
      ),
      bodyDigest: request.body === undefined ? null : sha256(canonical(request.body)),
      credential: null,
      account: null,
      mutation: false,
      committed: false,
      fault: null,
      outcome: "pending",
      status: null,
      responseBytes: 0,
    };
    this.recorder.add(record);
    try {
      if (options.signal?.aborted === true) throw new NoResponseError("aborted");
      const response = await this.#serve(request, options.signal, record);
      record.outcome = "responded";
      record.status = response.status;
      record.responseBytes = Buffer.byteLength(response.body);
      return response;
    } catch (error) {
      if (error instanceof NoResponseError) {
        record.outcome = "no_response";
        throw error;
      }
      // Code under test may swallow this error, so `verify` reports it again.
      const violation =
        error instanceof MockViolation ? error : new MockViolation("mock_defect", "send");
      record.outcome = "violation";
      this.recorder.violate(violation);
      if (violation === error) throw violation;
      throw new Error("the mock itself failed", { cause: error });
    } finally {
      record.endedAt = this.clock.now();
    }
  }

  /**
   * Throw unless the run was sound: no broken contract, every planned fault met, nothing pending.
   * Call it at the end of each test. Without it, a test can pass because nothing happened.
   */
  verify(options: { readonly allowViolations?: boolean } = {}): void {
    if (options.allowViolations !== true && this.recorder.violations.length > 0) {
      const rules = this.recorder.violations.map((entry) => `${entry.rule} at ${entry.location}`);
      throw new Error(`the run broke the mock's contract: ${rules.join("; ")}`);
    }
    const unused = this.faults.unused();
    if (unused.length > 0) throw new Error(`planned faults never happened: ${unused.join("; ")}`);
    if (this.recorder.requests.some((entry) => entry.outcome === "pending")) {
      throw new Error("a request is still pending");
    }
  }

  // --- Serving -------------------------------------------------------------------------------

  async #serve(
    request: TransportRequest,
    signal: AbortSignal | undefined,
    record: RecordedRequest,
  ): Promise<TransportResponse> {
    const plan = this.#plan(request, record);
    const fault = this.faults.take(plan.operation, request.path);
    record.fault = fault?.kind ?? null;

    const wait = fault?.kind === "slow" ? fault.milliseconds : this.#latency;
    if (fault?.kind === "stalled") await this.#hang(signal);
    if (wait > 0) await this.clock.sleep(wait, signal);
    if (fault?.kind === "connection_reset") throw new NoResponseError("connection_reset");

    const refused = fault === undefined ? undefined : refuse(fault, record, plan.origin);
    if (refused !== undefined) return refused;

    const tamper = tamperFor(fault);
    if (tamper !== HONEST && record.mutation) throw new MockViolation("fault_misplaced", "fault");
    const response = plan.run(tamper);
    if (tamper !== HONEST && canonical(response.body) === canonical(plan.run(HONEST).body)) {
      throw new MockViolation("fault_without_effect", `${plan.operation} ${fault?.kind ?? ""}`);
    }
    const committed = (): void => {
      if (!record.committed) {
        throw new MockViolation("fault_without_effect", `${plan.operation} ${fault?.kind ?? ""}`);
      }
    };
    switch (fault?.kind) {
      case "commit_then_timeout":
        committed();
        return this.#hang(signal);
      case "commit_then_reset":
        committed();
        throw new NoResponseError("connection_reset");
      case "commit_then_error":
        committed();
        return errorResponse(fault.status, 990_500, "Internal error", record, plan.origin);
      default:
        return fault === undefined ? response : damage(fault, response);
    }
  }

  /** Wait until the caller gives up. A caller that never does so is reported. */
  async #hang(signal: AbortSignal | undefined): Promise<never> {
    await this.clock.sleep(LONGEST_WAIT, signal);
    throw new MockViolation("unbounded_wait", "signal");
  }

  #plan(
    request: TransportRequest,
    record: RecordedRequest,
  ): {
    readonly operation: string;
    readonly origin: "rest" | "graphql" | "s3";
    readonly run: (tamper: Tamper) => TransportResponse;
  } {
    if (request.origin === "s3") {
      const call = matchS3(request.method, request.path);
      if (call === undefined) throw new MockViolation("unexpected_request", "path");
      const wrong = checkS3Arguments(call, request.query);
      if (wrong !== undefined) throw new MockViolation("unexpected_argument", wrong);
      if (request.body !== undefined) throw new MockViolation("unexpected_argument", "body");
      const owner = ACCOUNTS.find((entry) => entry.id === request.accountId);
      if (owner === undefined) throw new MockViolation("unknown_account", "accountId");
      record.operation = call.operation;
      return {
        operation: call.operation,
        origin: "s3",
        run: (tamper) => {
          const credential = this.#authenticate(request.authorization, record, "s3");
          if (credential instanceof ApiError) {
            return s3Error(
              credential.status,
              credential.status === 401 ? "Unauthorized" : "AccessDenied",
              credential.message,
            );
          }
          record.account = owner.alias;
          if (credential.account !== owner.alias) {
            return s3Error(403, "AccessDenied", "Access Denied");
          }
          const limited = this.#countRequest(credential, record, "s3");
          if (limited !== undefined) return limited;
          return serveS3(this.store, owner.alias, call, request.query, {
            age: tamper.age,
            repeatFirstPage: tamper.repeatPage,
            cycle: tamper.cycle,
            drop: tamper.drop,
            extra: tamper.foreign ? this.#foreignItems("r2_object", owner, call.bucket) : [],
          });
        },
      };
    }

    if (request.method === "POST" && request.path === "/graphql") {
      record.operation = "graphql.query";
      const body = request.body;
      const query = text(body, "query");
      const variables = isObject(body) ? (body["variables"] ?? {}) : null;
      if (query === undefined || !isObject(variables)) {
        throw new MockViolation("unexpected_argument", "body");
      }
      if (Object.keys(request.query).length > 0) {
        throw new MockViolation("unexpected_argument", "query");
      }
      return {
        operation: "graphql.query",
        origin: "graphql",
        run: (tamper) => this.#graphql(request, query, variables, tamper, record),
      };
    }

    const match = matchRoute(request.method, request.path);
    if (match === undefined) throw new MockViolation("unexpected_request", "path");
    const { route, params } = match;
    const wrong = checkArguments(route, request.query, request.body);
    if (wrong !== undefined) throw new MockViolation("unexpected_argument", wrong);
    record.operation = route.operation;
    record.mutation = route.mutation;
    return {
      operation: route.operation,
      origin: "rest",
      run: (tamper) => {
        try {
          return this.#rest(request, route, params, tamper, record);
        } catch (error) {
          if (!(error instanceof ApiError)) throw error;
          return errorResponse(error.status, error.code, error.message, record, "rest");
        }
      },
    };
  }

  #authenticate(
    header: string | undefined,
    record: RecordedRequest,
    origin: "rest" | "s3",
  ): Credential | ApiError {
    const token =
      origin === "s3"
        ? /^AWS4-HMAC-SHA256 Credential=([^/]+)\//u.exec(header ?? "")?.[1]
        : /^Bearer (\S+)$/u.exec(header ?? "")?.[1];
    const found = CREDENTIALS.find(
      (entry) => entry.token === token && (entry.kind === "s3") === (origin === "s3"),
    );
    if (found === undefined) return new ApiError(401, 1000, "Invalid API Token");
    record.credential = { alias: found.alias, generation: found.generation };
    const revoked = this.#revoked.has(`${found.alias}/${String(found.generation)}`);
    if (revoked || found.status !== "active") return new ApiError(401, 1000, "Invalid API Token");
    return found;
  }

  #rest(
    request: TransportRequest,
    route: Route,
    params: Readonly<Record<string, string>>,
    tamper: Tamper,
    record: RecordedRequest,
  ): TransportResponse {
    const credential = this.#authenticate(request.authorization, record, "rest");
    if (credential instanceof ApiError) throw credential;
    const limited = this.#countRequest(credential, record);
    if (limited !== undefined) return limited;

    const owner = accountByAlias(credential.account);
    const wantedAccount = params["account_id"];
    const wantedZone = params["zone_id"];
    record.account =
      ACCOUNTS.find(
        (entry) => entry.id === wantedAccount || entry.zones.some((zone) => zone.id === wantedZone),
      )?.alias ?? (wantedAccount === undefined && wantedZone === undefined ? owner.alias : null);

    if (route.operation === "tokens.verify.user" || route.operation === "tokens.verify.account") {
      const kind = route.operation === "tokens.verify.user" ? "user" : "account";
      if (credential.kind !== kind || (kind === "account" && wantedAccount !== owner.id)) {
        throw new ApiError(401, 1000, "Invalid API Token");
      }
      return envelope(
        { id: `${owner.idPrefix}${sha256(credential.token).slice(7, 35)}`, status: "active" },
        {},
        record,
      );
    }

    const zone = this.#authorize(route, credential, owner, wantedAccount, wantedZone);
    const call: Call = {
      store: this.store,
      now: this.clock.now(),
      account: owner,
      zone,
      params,
      query: request.query,
      body: isObject(request.body) ? request.body : {},
      age: tamper.age,
      newId: (form) => this.#newId(owner, form),
    };
    // Lists of zones show only what the credential covers.
    let handled = route.handle(call);
    if (route.operation === "zones.list" && handled.type === "list") {
      handled = {
        type: "list",
        items: handled.items.filter((item) => credential.zoneIds.includes(text(item, "id") ?? "")),
      };
      const wanted = request.query["account.id"];
      if (wanted !== undefined && wanted !== owner.id) handled = { type: "list", items: [] };
    }
    if (handled.type === "change") {
      const result = handled.commit();
      record.committed = true;
      return envelope(result, {}, record);
    }
    const foreign = tamper.foreign ? this.#foreignRest(route, call, owner) : [];
    if (handled.type === "value") {
      const value = foreign.length > 0 ? (foreign[0] ?? null) : handled.value;
      return envelope(value, {}, record);
    }
    const { result, info } = paginate(
      handled.items,
      route.paging,
      request.query,
      [route.operation, record.path, owner.alias],
      tamper,
      foreign,
    );
    return envelope(result, info, record);
  }

  #authorize(
    route: Route,
    credential: Credential,
    owner: Account,
    accountId: string | undefined,
    zoneId: string | undefined,
  ): Zone | undefined {
    const denied = new ApiError(403, 10000, "Authentication error");
    const zone = owner.zones.find((entry) => entry.id === zoneId);
    if (accountId !== undefined && accountId !== owner.id) throw denied;
    if (zoneId !== undefined && (zone === undefined || !credential.zoneIds.includes(zone.id))) {
      throw denied;
    }
    if (route.permission !== null) {
      const { permissions } = credential;
      const wider = route.permission.replace(/:read$/u, ":write");
      if (!permissions.includes(route.permission) && !permissions.includes(wider)) throw denied;
    }
    return zone;
  }

  #countRequest(
    credential: Credential,
    record: RecordedRequest,
    origin: "rest" | "graphql" | "s3" = "rest",
  ): TransportResponse | undefined {
    const now = this.clock.now();
    const key = `${credential.alias}/${String(credential.generation)}`;
    let window = this.#windows.get(key);
    if (window === undefined || now - window.start >= WINDOW) {
      window = { start: now, used: 0, last: 0 };
      this.#windows.set(key, window);
    }
    // A request that is computed twice, to check a fault's effect, still counts once.
    if (window.last !== record.sequence) window.used += 1;
    window.last = record.sequence;
    if (window.used <= this.#limit) return undefined;
    const seconds = Math.ceil((window.start + WINDOW - now) / 1000);
    return refuse({ kind: "rate_limited", retryAfter: seconds }, record, origin);
  }

  #newId(owner: Account, form: "hex" | "uuid"): string {
    this.#ids += 1;
    const id = `${owner.idPrefix}${sha256(`${owner.alias}/new/${String(this.#ids)}`).slice(7, 35)}`;
    return form === "hex"
      ? id
      : `${id.slice(0, 8)}-${id.slice(8, 12)}-4${id.slice(13, 16)}-a${id.slice(17, 20)}-${id.slice(20, 32)}`;
  }

  #foreignRest(route: Route, call: Call, owner: Account): readonly Json[] {
    const other = ACCOUNTS.find((entry) => entry.alias !== owner.alias) ?? owner;
    let handled: Handled;
    try {
      handled = route.handle({ ...call, account: other, zone: other.zones[0], query: {} });
    } catch {
      return [{ id: other.id, name: other.name }];
    }
    if (handled.type === "list") return handled.items.slice(0, 1);
    return handled.type === "value" ? [handled.value] : [];
  }

  #foreignItems(kind: Kind, owner: Account, parent: string): readonly JsonObject[] {
    const other = ACCOUNTS.find((entry) => entry.alias !== owner.alias) ?? owner;
    return this.store
      .list(kind, other.alias, parent)
      .slice(0, 1)
      .map(({ document }) => ({ ...document, key: `works/${other.zones[0]?.name ?? ""}.png` }));
  }

  #graphql(
    request: TransportRequest,
    query: string,
    variables: JsonObject,
    tamper: Tamper,
    record: RecordedRequest,
  ): TransportResponse {
    const credential = this.#authenticate(request.authorization, record, "rest");
    if (credential instanceof ApiError) return graphqlError(401, "Unauthorized", record);
    const limited = this.#countRequest(credential, record, "graphql");
    if (limited !== undefined) return limited;
    const owner = accountByAlias(credential.account);
    record.account = owner.alias;
    try {
      const fields = parseQuery(query, variables);
      checkAnalyticsPermission(fields, credential);
      const data = answer(fields, { account: owner, allowedZoneIds: credential.zoneIds });
      if (tamper.foreign) {
        const other = ACCOUNTS.find((entry) => entry.alias !== owner.alias);
        data["unexpected"] = { accountTag: other?.id ?? "" };
      }
      return json(200, { data, errors: null }, record);
    } catch (error) {
      if (!(error instanceof GraphqlError)) throw error;
      return graphqlError(error.status, error.message, record, error.code);
    }
  }
}

function checkAnalyticsPermission(fields: readonly Field[], credential: Credential): void {
  for (const viewer of fields) {
    for (const scope of viewer.fields) {
      const wanted = scope.name === "accounts" ? "account_analytics:read" : "analytics:read";
      if (!credential.permissions.includes(wanted)) {
        throw new GraphqlError(403, "does not have access to the path", "authz");
      }
    }
  }
}

// --- Pages -------------------------------------------------------------------------------------

function paginate(
  all: readonly Json[],
  paging: Paging,
  query: Readonly<Record<string, string>>,
  scope: readonly string[],
  tamper: Tamper,
  foreign: readonly Json[],
): { readonly result: Json; readonly info: JsonObject } {
  const wrap = (items: readonly Json[], field: string | null): Json =>
    field === null ? [...items] : { [field]: [...items] };
  const trim = (items: readonly Json[]): readonly Json[] => [
    ...items.slice(0, Math.max(0, items.length - tamper.drop)),
    ...foreign,
  ];
  if (paging.style === "none") return { result: wrap(trim(all), null), info: {} };

  const sizeName = paging.style === "page" ? "per_page" : paging.size;
  const size = Number((sizeName === null ? undefined : query[sizeName]) ?? paging.fallback);
  if (size < paging.least || size > paging.most) {
    throw new ApiError(400, 990_001, "The page size is outside the allowed range.");
  }
  if (paging.style === "page") {
    const page = Number(query["page"] ?? "1");
    const served = tamper.repeatPage && page > 1 ? page - 1 : page;
    const items = trim(all.slice((served - 1) * size, served * size));
    return {
      result: wrap(items, paging.items),
      info: {
        page,
        per_page: size,
        count: items.length,
        ...(paging.totals === false
          ? {}
          : { total_count: all.length, total_pages: Math.ceil(all.length / size) }),
      },
    };
  }

  const cursorName = paging.next === "next_page_token" ? "page_token" : "cursor";
  const filter = canonical(
    Object.fromEntries(Object.entries(query).filter(([key]) => key !== cursorName)),
  );
  const seal = sha256([...scope, filter].join("\n")).slice(7, 23);
  const given = query[cursorName];
  let offset = 0;
  if (given !== undefined) {
    const [mark, position] = Buffer.from(given, "base64url").toString("utf8").split(":");
    if (mark !== seal || !/^\d{1,9}$/u.test(position ?? "")) {
      throw new ApiError(400, 990_002, "The cursor is not valid for this request.");
    }
    offset = Number(position);
  }
  const start = tamper.repeatPage ? Math.max(0, offset - size) : offset;
  const items = trim(all.slice(start, start + size));
  const more = offset + size < all.length;
  const next = Buffer.from(`${seal}:${String(offset + size)}`, "utf8").toString("base64url");
  const token = tamper.cycle && given !== undefined ? given : more ? next : "";
  const result = wrap(items, paging.items);
  const info = {
    count: items.length,
    ...(paging.size === "per_page" ? { per_page: size } : {}),
  };
  switch (paging.next) {
    case "cursors.after":
      return { result, info: { ...info, cursors: token === "" ? {} : { after: token } } };
    case "result.cursor":
      return {
        result: isObject(result) ? { ...result, cursor: token, truncated: more } : result,
        info,
      };
    case "next_page_token":
      return { result, info: { ...info, next_page_token: token === "" ? null : token } };
    default:
      return { result, info: { ...info, cursor: token } };
  }
}

// --- Faults ------------------------------------------------------------------------------------

const HONEST: Tamper = { age: 0, repeatPage: false, cycle: false, drop: 0, foreign: false };

function tamperFor(fault: Fault | undefined): Tamper {
  switch (fault?.kind) {
    case "stale_read":
      return { ...HONEST, age: fault.milliseconds };
    case "duplicate_page":
      return { ...HONEST, repeatPage: true };
    case "cursor_cycle":
      return { ...HONEST, cycle: true };
    case "missing_items":
      return { ...HONEST, drop: fault.count };
    case "foreign_data":
      return { ...HONEST, foreign: true };
    default:
      return HONEST;
  }
}

/** Faults that answer before the provider looks at the request. */
function refuse(
  fault: Fault,
  record: RecordedRequest,
  origin: "rest" | "graphql" | "s3",
): TransportResponse | undefined {
  const error = (status: number, code: number, message: string): TransportResponse =>
    errorResponse(status, code, message, record, origin);
  switch (fault.kind) {
    case "unauthenticated":
      return error(401, 1000, "Invalid API Token");
    case "forbidden":
      return error(403, 10000, "Authentication error");
    case "not_found":
      return error(404, 990_404, "The resource was not found.");
    case "conflict":
      return error(409, 990_409, "The resource changed. Read it again.");
    case "rate_limited": {
      const response = error(429, 990_429, "Too many requests");
      const headers: Record<string, string> = { ...response.headers };
      if (fault.retryAfter !== null) headers["retry-after"] = String(fault.retryAfter);
      return { ...response, headers };
    }
    case "server_error":
      return error(fault.status, 990_500, "Internal error");
    case "html_error":
      return {
        status: fault.status,
        headers: { "content-type": "text/html" },
        body: "<html><head><title>Error</title></head><body>Gateway error</body></html>",
      };
    case "redirect":
      return { status: 302, headers: { location: fault.location }, body: "" };
    case "graphql_budget":
      return json(
        200,
        {
          data: null,
          errors: [
            {
              message: "The account has exceeded its rate limit. Please try again after 5 minutes.",
              path: null,
              extensions: { code: "budget", timestamp: "2026-01-01T00:00:00Z" },
            },
          ],
        },
        record,
      );
    default:
      return undefined;
  }
}

/** Faults that spoil a response the provider produced correctly. */
function damage(fault: Fault, response: TransportResponse): TransportResponse {
  switch (fault.kind) {
    case "truncated_body":
      return { ...response, body: response.body.slice(0, Math.floor(response.body.length / 2)) };
    case "empty_body":
      return { ...response, body: "" };
    case "wrong_shape":
      return { ...response, body: JSON.stringify({ ok: true, items: "none" }) };
    case "oversized_body":
      return { ...response, body: response.body + " ".repeat(fault.bytes) };
    case "success_false":
    case "unknown_field":
    case "graphql_partial":
      return { ...response, body: rewrite(fault.kind, response.body) };
    default:
      return response;
  }
}

function rewrite(
  kind: "success_false" | "unknown_field" | "graphql_partial",
  body: string,
): string {
  const parsed = JSON.parse(body) as Json;
  if (!isObject(parsed)) throw new Error(`${kind} needs a JSON object response`);
  if (kind === "success_false") {
    return JSON.stringify({
      ...parsed,
      success: false,
      errors: [{ code: 990_500, message: "The request failed." }],
    });
  }
  if (kind === "graphql_partial") {
    return JSON.stringify({
      ...parsed,
      errors: [
        {
          message: "unable to execute query, please try again later",
          path: ["viewer", "accounts", "0"],
          extensions: { timestamp: "2026-01-01T00:00:00Z" },
        },
      ],
    });
  }
  const add = (item: Json): Json => (isObject(item) ? { ...item, new_in_api: "unreviewed" } : item);
  const { result } = parsed;
  return JSON.stringify({
    ...parsed,
    ...(result === undefined
      ? {}
      : { result: Array.isArray(result) ? result.map(add) : add(result) }),
  });
}

// --- Responses ---------------------------------------------------------------------------------

function json(status: number, body: JsonObject, record: RecordedRequest): TransportResponse {
  return {
    status,
    headers: {
      "content-type": "application/json",
      "cf-ray": `fixture-${String(record.sequence).padStart(6, "0")}`,
    },
    body: JSON.stringify(body),
  };
}

function envelope(result: Json, info: JsonObject, record: RecordedRequest): TransportResponse {
  return json(
    200,
    {
      result,
      ...(Object.keys(info).length > 0 ? { result_info: info } : {}),
      success: true,
      errors: [],
      messages: [],
    },
    record,
  );
}

function graphqlError(
  status: number,
  message: string,
  record: RecordedRequest,
  code?: string,
): TransportResponse {
  const extensions = { timestamp: "2026-01-01T00:00:00Z", ...(code === undefined ? {} : { code }) };
  return json(status, { data: null, errors: [{ message, path: null, extensions }] }, record);
}

function errorResponse(
  status: number,
  code: number,
  message: string,
  record: RecordedRequest,
  origin: "rest" | "graphql" | "s3",
): TransportResponse {
  if (origin === "graphql") return graphqlError(status, message, record);
  if (origin === "s3") {
    if (record.method === "HEAD") return { status, headers: {}, body: "" };
    const names: Readonly<Record<number, string>> = {
      401: "Unauthorized",
      403: "AccessDenied",
      404: "NoSuchKey",
      409: "OperationAborted",
      429: "TooManyRequests",
      503: "ServiceUnavailable",
    };
    return s3Error(status, names[status] ?? "InternalError", message);
  }
  return json(
    status,
    { result: null, success: false, errors: [{ code, message }], messages: [] },
    record,
  );
}

// --- Leaks -------------------------------------------------------------------------------------

/** A token in the wrong place is a mistake of the caller. The record must not keep it. */
const withoutTokens = (value: string): string => {
  // Written with percent signs it is still a token. Then nothing of the text is kept.
  const plain = decodeLoosely(value);
  if (CREDENTIALS.some(({ token }) => plain.includes(token) && !value.includes(token)))
    return "(credential)";
  return CREDENTIALS.reduce((rest, { token }) => rest.replaceAll(token, "(credential)"), value);
};

/** What a text looks like inside base64, wherever it starts there. */
const inBase64 = (value: string): string[] =>
  [0, 1, 2].map((shift) => {
    const all = Buffer.from("\0".repeat(shift) + value).toString("base64");
    // The first and last characters also depend on what is beside the text.
    return all.slice(
      Math.ceil((shift * 4) / 3),
      Math.floor((all.replace(/=+$/u, "").length - 1) / 4) * 4,
    );
  });

/**
 * Every trace of data that must not appear in `output`: anything from an account other than
 * `allowed`, any credential, and any marked secret. The result names what was found, not its text.
 * Both accounts have things of the same name on purpose. If only such a name crosses over, there
 * is no trace in the text, so a test of a list has to compare it with the provider's own state.
 */
export function findLeaks(output: unknown, allowed: string | null): readonly string[] {
  const haystack = typeof output === "string" ? output : JSON.stringify(output ?? null);
  const forms = [haystack, decodeLoosely(haystack)];
  // The second group of a random UUID can look like a prefix. Its first group is the mark.
  const outside = (prefix: string) =>
    forms.map((form) =>
      form.replace(UUID, (all) => (all.toLowerCase().startsWith(prefix) ? all : "(uuid)")),
    );
  const found = new Set<string>();
  const seen = (needle: string | RegExp): boolean =>
    forms.some((form) => (typeof needle === "string" ? form.includes(needle) : needle.test(form)));
  for (const owner of ACCOUNTS) {
    if (owner.alias === allowed) continue;
    const id = new RegExp(
      `(?<![0-9a-f])${owner.idPrefix}(?:[0-9a-f]{4}(?:[0-9a-f]{24}|-)|-)`,
      "iu",
    );
    if (outside(owner.idPrefix).some((form) => id.test(form)))
      found.add(`identifier of ${owner.alias}`);
    if (seen(new RegExp(`(?:^|[^a-z0-9-])${owner.alias}-\\d`, "u")))
      found.add(`mark of ${owner.alias}`);
    if (seen(owner.name)) found.add(`name of ${owner.alias}`);
    if (seen(new RegExp(`(?:^|[^a-z0-9-])${owner.alias}\\.example\\.test`, "u"))) {
      found.add(`zone of ${owner.alias}`);
    }
  }
  if (CREDENTIALS.some(({ token }) => [token, ...inBase64(token)].some(seen)))
    found.add("credential");
  if (seen(SECRET_MARK)) found.add("marked secret");
  return [...found].sort();
}

const UUID = /(?<![0-9a-f])[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![0-9a-f])/giu;

/** Also what was written with percent signs more than once. */
function decodeLoosely(value: string): string {
  let [before, now] = ["", value];
  // Every step makes the text shorter, so this ends.
  while (now !== before) {
    before = now;
    now = before.replace(/%[0-9a-f]{2}/giu, (part) =>
      String.fromCharCode(Number.parseInt(part.slice(1), 16)),
    );
  }
  return now;
}
