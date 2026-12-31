import { canonicalize, isPlainObject, sha256, structuredDigest } from "@generatedart/contracts";
import {
  ConnectorError,
  CursorSealer,
  ERROR_STATUS,
  fail,
  HttpFailure,
  isMutation,
  parseResourceRef,
  partial,
  refKey,
  requireContext,
  requireProposed,
  succeed,
  type ActivityEvent,
  type AliasDirectory,
  type ApprovalUse,
  type AuditSink,
  type AuthorizationDecision,
  type Authorizer,
  type Clock,
  type Context,
  type Coverage,
  type CredentialBroker,
  type CredentialLease,
  type HttpPort,
  type HttpRequest,
  type MutationCall,
  type MutationClient,
  type OperationCall,
  type OperationClient,
  type Outcome,
  type Provenance,
  type ResolvedTarget,
  type ResourceRef,
} from "../contracts/index.ts";
import type { ManifestEntry, OperationManifest } from "../operations/index.ts";
import { decode, statusError, type Page } from "./decode.ts";
import { backoff, Pacer, parseRetryAfter, sleep } from "./pace.ts";
import { buildRequest, plainCopy, type RequestInput } from "./request.ts";
import { pathOwner } from "./verify.ts";

export interface TransportLimits {
  /** Requests at once for one credential and scope. */
  readonly concurrency: number;
  /** Requests for one call, with retries and pages. */
  readonly requests: number;
  /** Requests for one page. Retries happen here and nowhere else. */
  readonly attempts: number;
  readonly requestMs: number;
  readonly responseBytes: number;
  /** The longest wait the provider may ask for before the call gives up. */
  readonly waitMs: number;
}

export const DEFAULT_LIMITS: TransportLimits = {
  concurrency: 4,
  requests: 12,
  attempts: 3,
  requestMs: 20_000,
  responseBytes: 4 * 1024 * 1024,
  waitMs: 30_000,
};

export const DEFAULT_PAGE = 25;
export const MAX_PAGE = 100;
/** Tokens a list remembers, and the pages after which it ends anyway. */
const REMEMBERED = 100;
const LIST_PAGES = 1000;

export interface TransportPorts {
  readonly manifest: OperationManifest;
  readonly http: HttpPort;
  readonly directory: AliasDirectory;
  readonly authorizer: Authorizer;
  readonly broker: CredentialBroker;
  readonly audit: AuditSink;
  readonly clock: Clock;
  readonly cursors?: CursorSealer;
  readonly random?: () => number;
  readonly limits?: Partial<TransportLimits>;
}

/** Everything known about a running call. Fields fill in as it proceeds. */
interface Call {
  readonly context: Context;
  readonly entry: ManifestEntry;
  readonly target: ResourceRef;
  readonly approval: ApprovalUse | null;
  readonly argumentDigest: ActivityEvent["argumentDigest"];
  readonly startedAt: string;
  readonly beforeDigest: ActivityEvent["beforeDigest"];
  decision: AuthorizationDecision | null;
  requests: number;
  providerRequestId: string | null;
}

/** Where a list continues. Sealed inside the cursor. */
interface Position {
  /** Token or number of the page to read. Null for the first page. */
  readonly page: string | null;
  /** Items of that page that were already returned. */
  readonly skip: number;
  /** Digest of a partly delivered page, checked on resume before applying its offset. */
  readonly pageDigest: string | null;
  /** Items in the pages before it. */
  readonly before: number;
  /** Digest of the page before it, to notice a provider that repeats itself. */
  readonly previous: string | null;
  /** Pages before it. */
  readonly pages: number;
  /** Short digests of the latest tokens, to notice a provider that goes round in circles. */
  readonly tokens: readonly string[];
}

const START: Position = {
  ...{ page: null, skip: 0, pageDigest: null, before: 0, previous: null, pages: 0, tokens: [] },
};
/** Enough of a digest to tell the tokens of one list apart. */
const short = (token: string) => sha256(token).slice(7, 19);
const RETRIED = new Set(["rate_limited", "provider_unavailable", "network_failure"]);
const COMPLETE: Coverage = { complete: true, items: null, pages: null, missing: [] };

const denied = (reason: string) => new ConnectorError("policy_denied", reason);
const asError = (error: unknown): ConnectorError =>
  error instanceof ConnectorError
    ? error
    : new ConnectorError("internal_error", "unexpected fault");

/** Implements the reading and the changing side over injected ports. */
export class CloudflareTransport implements OperationClient, MutationClient {
  readonly #ports: TransportPorts;
  readonly #limits: TransportLimits;
  readonly #cursors: CursorSealer;
  readonly #random: () => number;
  readonly #pacer: Pacer;

  constructor(ports: TransportPorts) {
    this.#ports = ports;
    this.#limits = { ...DEFAULT_LIMITS, ...ports.limits };
    if (
      Object.entries(this.#limits).some(
        ([name, value]) => !Number.isSafeInteger(value) || value < (name === "waitMs" ? 0 : 1),
      )
    )
      throw new TypeError("invalid transport limit");
    this.#cursors = ports.cursors ?? new CursorSealer();
    this.#random = ports.random ?? Math.random;
    this.#pacer = new Pacer(ports.clock, this.#limits.concurrency);
  }

  get live(): boolean {
    return !this.#ports.http.synthetic;
  }

  async read<T>(context: Context, given: OperationCall, signal?: AbortSignal): Promise<Outcome<T>> {
    let call: OperationCall;
    try {
      call = plainCopy(given);
      if (
        !isPlainObject(call) ||
        typeof call.operationId !== "string" ||
        Object.keys(call).some(
          (key) => !["operationId", "target", "params", "limit", "cursor"].includes(key),
        ) ||
        (call.params !== undefined && !isPlainObject(call.params)) ||
        (call.cursor !== undefined && typeof call.cursor !== "string")
      )
        throw new ConnectorError("invalid_request", "the read arguments have the wrong shape");
    } catch (error) {
      return fail(asError(error), this.#provenance(null, COMPLETE));
    }
    return this.#run(context, call, null, null, async (state) => {
      const { entry } = state;
      if (isMutation(entry.descriptor.risk)) throw denied("this operation is not a read");
      const isList = entry.descriptor.pagination.mode !== "single";
      const limit = call.limit ?? DEFAULT_PAGE;
      if (!isList && (call.limit !== undefined || call.cursor !== undefined)) {
        throw new ConnectorError("invalid_request", "this operation returns one thing");
      }
      const most = entry.maxItems ?? MAX_PAGE;
      if (!Number.isInteger(limit) || limit < 1 || limit > most) {
        throw new ConnectorError("invalid_request", `the limit is 1 to ${most}`);
      }
      const params = call.params ?? {};
      const input = this.#splitParams(entry, params);
      const isFiltered = Object.keys(params).length > 0;
      const decision = await this.#authorize(state);
      const binding = {
        ...{ context: state.context, operationId: entry.descriptor.id },
        query: { target: refKey(state.target), params, limit },
        revision: `${decision.grantRevision}/${this.#ports.manifest.digest}`,
      };
      const now = this.#ports.clock.now();
      const start =
        call.cursor === undefined
          ? START
          : (JSON.parse(this.#cursors.open(binding, call.cursor, now)) as Position);
      await this.#record(state, "decision", "pending", null);

      const outcome = await this.#within(state, signal, async (lease, stop) => {
        const send = (paging: RequestInput["params"]) =>
          this.#fetch(state, lease, stop, { ...input, paging });
        if (!isList) {
          const page = await send({});
          return page.incomplete === null
            ? succeed(page.data, this.#provenance(state, COMPLETE))
            : partial(
                page.data,
                this.#provenance(state, {
                  ...COMPLETE,
                  complete: false,
                  missing: ["provider errors"],
                }),
                page.incomplete,
              );
        }
        return this.#list(state, start, limit, isFiltered, send, (position) =>
          this.#cursors.seal(binding, JSON.stringify(position), this.#ports.clock.now()),
        );
      });
      // The grant may have changed while the provider answered.
      await this.#authorize(state);
      await this.#record(state, "result", outcome.status, outcome.error?.code ?? null);
      if (signal?.aborted) throw new ConnectorError("cancelled", "stopped by the caller");
      this.#left(state);
      this.#resolve(state);
      return outcome as Outcome<T>;
    });
  }

  async mutate(
    context: Context,
    given: MutationCall,
    signal?: AbortSignal,
  ): Promise<Outcome<unknown>> {
    let call: MutationCall;
    try {
      // What is checked, approved and recorded is what is sent, whatever the caller does meanwhile.
      call = plainCopy(given);
    } catch (error) {
      return fail(asError(error), this.#provenance(null, COMPLETE));
    }
    return this.#run(context, call, call.approval, call.beforeDigest, async (state) => {
      const { entry } = state;
      const { risk, dataClass } = entry.descriptor;
      if (!isMutation(risk)) throw denied("this operation is not a change");
      if (this.live) {
        throw new ConnectorError("operation_disabled", "changes run only against a fixture");
      }
      if (dataClass === "secret") {
        throw new ConnectorError("operation_disabled", "secret values are never sent from here");
      }
      const input = {
        ...{ params: this.#ports.manifest.checkQuery(entry.descriptor.id, call.params ?? {}) },
        ...{ body: call.body ?? {}, files: call.files ?? [] },
      };
      await this.#authorize(state);
      requireProposed(call, (ref) => this.#ports.directory.resolve(context, ref));
      // Built once before anything is recorded, so that a bad argument leaves no intent.
      buildRequest({ entry, pathIds: this.#resolve(state).pathIds, ...input });

      return this.#within(state, signal, async (lease, stop, letGo) => {
        await this.#record(state, "intent", "pending", null);
        let outcome: Outcome<unknown>;
        try {
          const page = await this.#once(state, lease, stop, input, call, letGo);
          outcome = succeed(page.data, this.#provenance(state, COMPLETE));
          if (page.incomplete !== null) throw new ConnectorError("malformed_response", "errors");
        } catch (error) {
          outcome = fail(this.#afterSending(error, state), this.#provenance(state, COMPLETE));
        }
        try {
          await this.#record(state, "result", outcome.status, outcome.error?.code ?? null);
        } catch {
          // The change may have happened and there is no record of it.
          const lost = new ConnectorError("mutation_uncertain", "the result was not recorded");
          return fail(lost, this.#provenance(state, COMPLETE));
        }
        return outcome;
      });
    });
  }

  /** What a failed attempt to change something says about the provider's state. */
  #afterSending(error: unknown, { requests }: Call): ConnectorError {
    const known = asError(error);
    // Only a clear refusal, or a request that never left, proves that nothing changed.
    const refused = ["unauthorized", "forbidden", "not_found", "conflict", "rate_limited"];
    const isClear =
      requests === 0 ||
      refused.includes(known.code) ||
      (known.code === "provider_rejected" && known.reason.startsWith("status 4")) ||
      (known.code === "network_failure" && known.reason === NOT_SENT);
    return isClear
      ? known
      : new ConnectorError("mutation_uncertain", `the answer is not known: ${known.code}`);
  }

  async #run<T>(
    context: Context,
    call: Pick<MutationCall, "operationId" | "target" | "params" | "body" | "files">,
    approval: ApprovalUse | null,
    beforeDigest: ActivityEvent["beforeDigest"],
    work: (state: Call) => Promise<Outcome<T>>,
  ): Promise<Outcome<T>> {
    let state: Call | null = null;
    try {
      requireContext(context);
      const entry = this.#ports.manifest.get(call.operationId);
      const target = parseResourceRef(call.target);
      const { targetKind, scope, transport } = entry.descriptor;
      if (transport === "local") {
        throw new ConnectorError("invalid_request", "a local operation sends nothing");
      }
      const isFit =
        target.kind === (targetKind ?? (scope === "none" ? "account" : scope)) &&
        (targetKind !== null || target.alias === target.scopeAlias);
      if (!isFit) throw new ConnectorError("invalid_request", "the target has the wrong kind");
      if (target.environment !== context.environment) {
        throw denied("the target is in another environment");
      }
      const files = (call.files ?? []).map(({ name, contentType, bytes }) => ({
        ...{ name, contentType, digest: sha256(bytes) },
      }));
      const args = { params: call.params ?? {}, body: call.body ?? {}, files };
      state = {
        ...{ context, entry, target, approval, beforeDigest },
        argumentDigest: structuredDigest("cloudflare-arguments/v1", args),
        startedAt: this.#timestamp(),
        ...{ decision: null, requests: 0, providerRequestId: null },
      };
      return await work(state);
    } catch (error) {
      const known = asError(error);
      const provenance = this.#provenance(state, COMPLETE, call.operationId);
      if (state !== null && known.code !== "audit_unavailable") {
        try {
          await this.#record(state, "result", ERROR_STATUS[known.code], known.code);
        } catch (lost) {
          return fail(asError(lost), provenance);
        }
      }
      return fail(known, provenance);
    }
  }

  #splitParams(entry: ManifestEntry, params: Readonly<Record<string, unknown>>) {
    const inBody = new Set(entry.body?.fields);
    const pick = (wanted: boolean) =>
      Object.fromEntries(Object.entries(params).filter(([name]) => inBody.has(name) === wanted));
    return {
      params: this.#ports.manifest.checkQuery(entry.descriptor.id, pick(false)),
      body: pick(true),
    };
  }

  /** The timer of a call can be late if the process was busy. Then only the clock tells. */
  #left({ context }: Call): number {
    const left = Date.parse(context.deadline) - this.#ports.clock.now();
    if (left <= 0) throw new ConnectorError("deadline_exceeded", "the deadline has passed");
    return left;
  }

  /** Asks policy, and refuses if the grant changed since this call began. */
  async #authorize(state: Call, stop?: AbortSignal): Promise<AuthorizationDecision> {
    const { context, entry, target, approval } = state;
    let decision: AuthorizationDecision;
    // The first and the last question are asked while no timer of the call runs.
    const late = new AbortController();
    const signal = stop ?? late.signal;
    const left = this.#left(state);
    const cancel =
      stop === undefined
        ? this.#ports.clock.after(left, () => {
            late.abort(new ConnectorError("deadline_exceeded", "policy did not answer in time"));
          })
        : () => undefined;
    try {
      const request = { context, descriptor: entry.descriptor, target, approval };
      decision = await race(this.#ports.authorizer.authorize(request), signal);
    } catch {
      signal.throwIfAborted();
      throw denied("policy did not answer");
    } finally {
      cancel();
    }
    if ((decision.allowed as unknown) !== true) throw denied("policy refused");
    const { decision: before } = state;
    if (
      before !== null &&
      (before.grantRevision !== decision.grantRevision ||
        before.policyRevision !== decision.policyRevision)
    ) {
      throw denied("the grant or policy changed during the call");
    }
    state.decision = decision;
    return decision;
  }

  #resolve({ context, entry, target, decision }: Call): ResolvedTarget {
    const ref = pathOwner(entry, target);
    const resolved = this.#ports.directory.resolve(context, ref);
    if (resolved === null) throw denied("the target is not granted");
    if (resolved.grantRevision !== decision?.grantRevision) {
      throw denied("the grant changed during the call");
    }
    return resolved;
  }

  /**
   * Runs `work` with a credential and a signal that ends it for any reason. After `letGo` the
   * caller can no longer end it.
   */
  async #within<T>(
    state: Call,
    signal: AbortSignal | undefined,
    work: (lease: CredentialLease, stop: AbortSignal, letGo: () => void) => Promise<T>,
  ): Promise<T> {
    const { context, entry } = state;
    const { clock, broker } = this.#ports;
    const remaining = this.#left(state);
    if (signal?.aborted === true) throw new ConnectorError("cancelled", "stopped by the caller");
    const controller = new AbortController();
    const end = (code: "deadline_exceeded" | "cancelled" | "credential_unavailable") => () => {
      controller.abort(new ConnectorError(code, "the call was ended"));
    };
    const ends: [AbortSignal, () => void][] = [];
    const watch = (one: AbortSignal, stop: () => void) => {
      if (one.aborted) stop();
      one.addEventListener("abort", stop, { once: true });
      ends.push([one, stop]);
    };
    const cancelTimer = clock.after(remaining, end("deadline_exceeded"));
    const cancel = end("cancelled");
    if (signal !== undefined) watch(signal, cancel);
    const letGo = () => signal?.removeEventListener("abort", cancel);
    try {
      const lease = await race(broker.acquire(context, entry.descriptor), controller.signal);
      watch(lease.revoked, end("credential_unavailable"));
      return await work(lease, controller.signal, letGo);
    } catch (error) {
      // Whatever broke first because of the signal, the reason of the signal is the cause.
      if (controller.signal.aborted) throw controller.signal.reason;
      throw error;
    } finally {
      cancelTimer();
      for (const [one, stop] of ends) one.removeEventListener("abort", stop);
    }
  }

  /** One page, with the only retries there are. */
  async #fetch(
    state: Call,
    lease: CredentialLease,
    stop: AbortSignal,
    input: Omit<RequestInput, "entry" | "pathIds">,
  ): Promise<Page> {
    const { attempts, requests, waitMs } = this.#limits;
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.#once(state, lease, stop, input, null);
      } catch (error) {
        const known = asError(error);
        const wait = known.retryAfterMs ?? backoff(attempt, this.#random);
        const left = Date.parse(state.context.deadline) - this.#ports.clock.now();
        const isWorthIt = attempt < attempts && state.requests < requests;
        if (
          stop.aborted ||
          !RETRIED.has(known.code) ||
          !isWorthIt ||
          wait > waitMs ||
          wait >= left
        ) {
          throw known;
        }
        await sleep(this.#ports.clock, wait, stop);
      }
    }
  }

  async #once(
    state: Call,
    lease: CredentialLease,
    stop: AbortSignal,
    input: Omit<RequestInput, "entry" | "pathIds">,
    call: MutationCall | null,
    letGo: () => void = () => undefined,
  ): Promise<Page> {
    const { http, clock } = this.#ports;
    const lane = canonicalize([
      lease.generation,
      state.context.projectKey,
      state.target.scopeAlias,
    ]);
    const leave = await this.#enter(lane, stop);
    try {
      // Asked for every request, because a grant can end between two of them.
      await this.#authorize(state, stop);
      const { pathIds } = this.#resolve(state);
      const unsigned = buildRequest({ entry: state.entry, pathIds, ...input });
      stop.throwIfAborted();
      this.#left(state);
      letGo();
      const signature = await race(lease.sign(unsigned, call), stop);
      stop.throwIfAborted();
      this.#left(state);
      const request = { ...unsigned, headers: { ...signature, ...unsigned.headers } };
      state.requests += 1;

      const timeout = new AbortController();
      const cancel = clock.after(this.#limits.requestMs, () => {
        timeout.abort(new ConnectorError("network_failure", "no answer in time"));
      });
      try {
        const signal = AbortSignal.any([stop, timeout.signal]);
        const { status, headers, bytes } = await race(
          this.#exchange(http, request, signal),
          signal,
        );
        const ray = headers["cf-ray"] ?? "";
        const providerRay = /^[0-9a-f]{16,32}-[A-Z]{3}$/.test(ray);
        const fixtureRay = http.synthetic && /^(?:ray|fixture|fixture-ray)-[0-9]{1,12}$/.test(ray);
        state.providerRequestId = providerRay || fixtureRay ? ray : null;
        const wait = parseRetryAfter(headers["retry-after"], clock.now());
        try {
          const error = statusError(status, bytes, wait);
          if (error !== null) throw error;
          const bucket = pathIds["bucket_name"];
          const prefix = input.params["prefix"];
          const s3Scope =
            typeof bucket === "string" && typeof prefix === "string"
              ? { bucket, prefix }
              : undefined;
          return decode(state.entry, headers, bytes, s3Scope);
        } catch (error) {
          if (asError(error).code === "rate_limited") this.#pacer.block(lane, wait ?? 1000);
          throw error;
        }
      } finally {
        cancel();
      }
    } finally {
      leave();
    }
  }

  async #enter(lane: string, stop: AbortSignal): Promise<() => void> {
    const wait = this.#pacer.wait(lane);
    if (wait > this.#limits.waitMs) {
      throw new ConnectorError("rate_limited", "the provider asked to wait", wait);
    }
    return this.#pacer.enter(lane, stop);
  }

  async #exchange(http: HttpPort, request: HttpRequest, signal: AbortSignal) {
    try {
      const { status, headers, body } = await http.send(request, signal);
      if (!Number.isInteger(status) || status < 100 || status > 599 || !isPlainObject(headers))
        throw new ConnectorError("malformed_response", "invalid response metadata");
      const normalized: Record<string, string> = Object.create(null) as Record<string, string>;
      for (const [name, value] of Object.entries(headers)) {
        const lower = name.toLowerCase();
        if (
          !/^[a-z0-9!#$%&'*+.^_`|~-]{1,128}$/.test(lower) ||
          typeof value !== "string" ||
          /[\r\n\0]/u.test(value) ||
          value.length > 8192 ||
          Object.hasOwn(normalized, lower)
        )
          throw new ConnectorError("malformed_response", "invalid response headers");
        normalized[lower] = value;
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of body) {
        if (!(chunk instanceof Uint8Array))
          throw new ConnectorError("malformed_response", "response body is not bytes");
        size += chunk.byteLength;
        if (size > this.#limits.responseBytes) {
          throw new ConnectorError("response_too_large", "the answer is over the limit");
        }
        chunks.push(chunk);
      }
      return { status, headers: normalized, bytes: Buffer.concat(chunks) };
    } catch (error) {
      if (error instanceof ConnectorError) throw error;
      const isUnsent = error instanceof HttpFailure && !error.sent;
      throw new ConnectorError("network_failure", isUnsent ? NOT_SENT : "no complete answer");
    }
  }

  async #list(
    state: Call,
    start: Position,
    limit: number,
    isFiltered: boolean,
    send: (paging: RequestInput["params"]) => Promise<Page>,
    seal: (position: Position) => string,
  ): Promise<Outcome<unknown>> {
    const { paging, descriptor } = state.entry;
    // A page may have to be larger than what was asked for. `skip` then says where to go on.
    const most = Math.min(limit, descriptor.pagination.maxPageSize ?? limit);
    const size = Math.max(most, paging?.minPageSize ?? 1);
    const items: unknown[] = [];
    let position = start;
    let pages = 0;

    const finish = (next: Position | null, gap?: { why: string; reason: string }) => {
      const cursor = next === null ? null : seal(next);
      const seen = { items: items.length, pages };
      return gap === undefined
        ? succeed(items, this.#provenance(state, { ...seen, complete: true, missing: [] }), cursor)
        : partial(
            items,
            this.#provenance(state, { ...seen, complete: false, missing: [gap.why] }),
            gap.reason,
            cursor,
          );
    };

    for (;;) {
      const parameters: Record<string, unknown> = {};
      if (paging !== null) {
        if (paging.sizeParameter !== null) parameters[paging.sizeParameter] = size;
        if (paging.parameter === "page") parameters["page"] = Number(position.page ?? "1");
        else if (position.page !== null) parameters[paging.parameter] = position.page;
      }
      let page: Page;
      try {
        page = await send(parameters);
      } catch (error) {
        const known = asError(error);
        // What was read stays useful, unless access ended.
        if (items.length === 0 || ERROR_STATUS[known.code] === "denied" || isEnded(known))
          throw known;
        return finish(position, { why: "later pages", reason: `stopped by ${known.code}` });
      }
      pages += 1;
      const all = page.data as unknown[];
      const digest = all.length === 0 ? null : sha256(JSON.stringify(all));
      if (position.skip > 0 && position.pageDigest !== digest)
        throw new ConnectorError("cursor_invalid", "the partly delivered page changed");
      if (digest !== null && digest === position.previous) {
        return finish(null, { why: "later pages", reason: "the provider repeated a page" });
      }

      const room = limit - items.length;
      items.push(...all.slice(position.skip, position.skip + room));
      const used = Math.min(all.length, position.skip + room);
      const seen = position.before + all.length;
      const isLast = this.#isLast(state.entry, position, page, seen);
      // An incomplete page still has items, and the cursor leads to those that did not fit.
      const gap =
        page.incomplete === null ? undefined : { why: "provider errors", reason: page.incomplete };
      if (used < all.length) return finish({ ...position, skip: used, pageDigest: digest }, gap);
      if (isLast) {
        if (gap !== undefined) return finish(null, gap);
        // Some totals ignore filters, so with a filter a higher total proves nothing.
        return !isFiltered && page.total !== null && page.total > seen
          ? finish(null, {
              why: "items the provider counted",
              reason: "fewer items than the total",
            })
          : finish(null);
      }
      const token = page.next === null ? null : short(page.next);
      const isCircle = token !== null && position.tokens.includes(token);
      if (isCircle || position.pages + 1 >= LIST_PAGES) {
        const reason = isCircle ? "the provider repeated a page" : "the list has too many pages";
        return finish(null, { why: "later pages", reason });
      }
      position = {
        page: paging?.parameter === "page" ? String(Number(position.page ?? "1") + 1) : page.next,
        ...{ skip: 0, pageDigest: null, before: seen, previous: digest, pages: position.pages + 1 },
        tokens: token === null ? [] : [...position.tokens, token].slice(-REMEMBERED),
      };
      if (items.length >= limit || gap !== undefined) return finish(position, gap);
      if (state.requests >= this.#limits.requests) {
        return finish(position, { why: "later pages", reason: "the request budget is used up" });
      }
    }
  }

  #isLast({ paging }: ManifestEntry, position: Position, page: Page, seen: number): boolean {
    if (paging === null) return true;
    if (paging.parameter !== "page") return page.next === null;
    if ((page.data as unknown[]).length === 0) return true;
    // The provider may return fewer items per page than asked for, so a short page is no end.
    if (page.total !== null) return seen >= page.total;
    return page.totalPages !== null && Number(position.page ?? "1") >= page.totalPages;
  }

  #timestamp(): string {
    return new Date(this.#ports.clock.now()).toISOString();
  }

  #provenance(state: Call | null, coverage: Coverage, operationId = ""): Provenance {
    const descriptor = state?.entry.descriptor;
    return {
      // An ID that is not in the manifest is input, and is not repeated.
      operationId: descriptor?.id ?? (this.#knows(operationId) ? operationId : "unknown"),
      operationVersion: descriptor?.version ?? 1,
      manifestDigest: this.#ports.manifest.digest,
      evidenceClass: this.live ? "observed" : "synthetic",
      observedAt: this.#timestamp(),
      coverage,
      requests: state?.requests ?? 0,
      providerRequestId: state?.providerRequestId ?? null,
    };
  }

  #knows(id: string): boolean {
    return this.#ports.manifest.list().some(({ descriptor }) => descriptor.id === id);
  }

  async #record(
    state: Call,
    kind: ActivityEvent["kind"],
    status: ActivityEvent["status"],
    errorCode: ActivityEvent["errorCode"],
  ): Promise<void> {
    const { context, entry, target, approval, decision } = state;
    const { projectKey, principalId, environment, requestId } = context;
    try {
      await this.#ports.audit.append({
        ...{ kind, projectKey, principalId, environment, requestId, target, status, errorCode },
        operationId: entry.descriptor.id,
        operationVersion: entry.descriptor.version,
        manifestDigest: this.#ports.manifest.digest,
        argumentDigest: state.argumentDigest,
        policyRevision: decision?.policyRevision ?? null,
        grantRevision: decision?.grantRevision ?? null,
        planDigest: approval?.binding.planDigest ?? null,
        approvalRef: approval?.approvalRef ?? null,
        attempt: state.requests,
        providerRequestId: state.providerRequestId,
        beforeDigest: state.beforeDigest,
        // The executor reads the state back and records it. An answer does not prove it.
        afterDigest: null,
        startedAt: state.startedAt,
        finishedAt: kind === "result" ? this.#timestamp() : null,
        evidenceClass: this.live ? "observed" : "synthetic",
      });
    } catch {
      throw new ConnectorError("audit_unavailable", "the event was not stored");
    }
  }
}

const NOT_SENT = "the request was not sent";

const ENDED = ["deadline_exceeded", "cancelled", "internal_error", "credential_unavailable"];
const isEnded = ({ code }: ConnectorError) => ENDED.includes(code);

/** Settles with `promise`, or rejects with the reason of `signal` if that comes first. */
function race<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => {
      reject(signal.reason as Error);
    };
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    promise.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", stop);
    });
  });
}
