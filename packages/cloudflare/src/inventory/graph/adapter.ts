import { isTimestamp, structuredDigest } from "@generatedart/contracts";
import {
  ALIAS_SCHEMA,
  type AliasDirectory,
  type Authorizer,
  type Clock,
  compileSchema,
  ConnectorError,
  type Context,
  type CursorSealer,
  fail,
  type OperationClient,
  type OperationDescriptor,
  type Outcome,
  outcomeSchema,
  parseDescriptor,
  partial,
  type Provenance,
  refKey,
  requireContext,
  type ResourceKind,
  type ResourceRef,
  type Schema,
  succeed,
} from "../../index.ts";
import { MANIFEST, UPSTREAM } from "../../core/operations/index.ts";
import { dig, type Field, text } from "./fields.ts";

/** What an inventory needs to know about a grant beyond single lookups. */
export interface InventoryDirectory extends AliasDirectory {
  /**
   * Every reference of a kind in the caller's grant. A null scope means all of them. A zone is its
   * own scope, but here an account's alias gives the zones in that account.
   */
  granted(context: Context, kind: ResourceKind, scopeAlias: string | null): readonly ResourceRef[];
  /**
   * For places where the provider or Wrangler gives a name and no ID, such as a queue. The scope
   * of a zone's name is the account that holds the zone.
   */
  aliasOfName(
    context: Context,
    kind: ResourceKind,
    scopeAlias: string,
    name: string,
  ): ResourceRef | null;
}

export interface InventoryHost {
  readonly client: OperationClient;
  readonly directory: InventoryDirectory;
  readonly authorizer: Authorizer;
  readonly clock: Clock;
  readonly cursors: CursorSealer;
  /** The operations that exist for this host. One that is missing or disabled is never sent. */
  readonly operations: ReadonlyMap<string, OperationDescriptor>;
}

export const DEFAULT_LIMIT = 25;
export const MAX_LIMIT = 100;
/** Provider pages one call may read. The rest needs another call with the cursor. */
export const MAX_PAGES = 10;

const operations = new Map(MANIFEST.list().map(({ descriptor }) => [descriptor.id, descriptor]));

/** Reviewed operations, disabled ones too. Inventory defines none of its own. */
export const manifestReads = (...ids: string[]): OperationDescriptor[] =>
  ids.map((id) => {
    const found = operations.get(id);
    if (found?.risk !== "READ") throw new TypeError(`${id} is not a read in the manifest`);
    return found;
  });

/**
 * A read that a tool needs and the manifest does not have. It says what to review and can never
 * run, because the transport knows only the manifest.
 */
export const proposedRead = (
  id: string,
  path: string,
  kind: ResourceKind | null,
  permission: string,
  mode: OperationDescriptor["pagination"]["mode"] = "single",
): OperationDescriptor =>
  parseDescriptor({
    ...{ id, version: 1, transport: "rest", method: "GET", path, scope: "account" },
    ...{ targetKind: kind, risk: "READ", dataClass: "metadata", entitlement: null },
    pagination: { mode, maxPageSize: null },
    permissionCandidates: [permission],
    sourceRevision: UPSTREAM.revision,
    disabledReason: "it is not in the operation manifest",
  });

/** A question about data we already hold. */
export const localRead = (id: string): OperationDescriptor =>
  parseDescriptor({
    id,
    version: 1,
    transport: "local",
    method: null,
    path: null,
    scope: "none",
    targetKind: null,
    risk: "READ",
    dataClass: "configuration",
    pagination: { mode: "cursor", maxPageSize: MAX_LIMIT },
    permissionCandidates: [],
    entitlement: null,
    sourceRevision: null,
    disabledReason: null,
  });

export interface Reply {
  data: unknown;
  next: string | null;
  /** False when the answer stops early, so that what it lacks may still exist. */
  complete: boolean;
}
export interface Answer<T> {
  data: T;
  items: number | null;
  next?: string | null;
}

type Params = Readonly<Record<string, unknown>>;

/**
 * One tool call. Every provider request goes through `read`, and `finish` asks policy again about
 * everything that was read, so that nothing is returned under a grant that has changed.
 */
export class Session {
  readonly host: InventoryHost;
  readonly context: Context;
  readonly #tool: string;
  readonly #used = new Map<
    string,
    { descriptor: OperationDescriptor; target: ResourceRef | null }
  >();
  readonly #missing: string[] = [];
  readonly #requestIds: (string | null)[] = [];
  readonly #manifests = new Set<string | null>();
  #firstError: ConnectorError | null = null;
  #succeeded = 0;
  #requests = 0;
  #observedAt: string | null = null;
  #synthetic = false;
  #revision: string | null = null;
  #policyRevision: string | null = null;

  constructor(host: InventoryHost, context: Context, tool: string) {
    this.host = host;
    this.context = context;
    this.#tool = tool;
  }

  /** The grant revision that this call works under. */
  get revision(): string {
    if (this.#revision === null) throw new ConnectorError("policy_denied", "target is not granted");
    return this.#revision;
  }

  /** Same answer for a target that does not exist and one that is not granted. */
  require(target: ResourceRef): Readonly<Record<string, string>> {
    const found = this.host.directory.resolve(this.context, target);
    if (found === null) throw new ConnectorError("policy_denied", "target is not granted");
    this.#revision ??= found.grantRevision;
    if (found.grantRevision !== this.#revision) {
      throw new ConnectorError("policy_denied", "the grant changed");
    }
    return found.pathIds;
  }

  async allow(descriptor: OperationDescriptor, target: ResourceRef | null): Promise<void> {
    if (target !== null) this.require(target);
    const decision = await this.host.authorizer
      .authorize({ context: this.context, descriptor, target, approval: null })
      .catch(() => null);
    if (decision?.allowed !== true) {
      throw new ConnectorError("policy_denied", "the operation is not allowed");
    }
    this.#revision ??= decision.grantRevision;
    this.#policyRevision ??= decision.policyRevision;
    if (
      decision.grantRevision !== this.#revision ||
      decision.policyRevision !== this.#policyRevision
    ) {
      throw new ConnectorError("policy_denied", "the grant or policy changed");
    }
    if (target !== null) this.require(target);
  }

  /** Allows a local operation, and has `finish` ask again. */
  async local(descriptor: OperationDescriptor, evidence: "synthetic" | "observed"): Promise<void> {
    await this.allow(descriptor, null);
    this.#used.set(descriptor.id, { descriptor, target: null });
    this.#synthetic ||= evidence === "synthetic";
    this.#succeeded++;
  }

  async read(
    operationId: string,
    target: ResourceRef,
    options: { params?: Params; limit?: number; cursor?: string | null } = {},
  ): Promise<Reply> {
    const descriptor = this.host.operations.get(operationId);
    if (descriptor === undefined || descriptor.disabledReason !== null) {
      throw new ConnectorError("operation_disabled", operationId);
    }
    await this.allow(descriptor, target);
    if (this.host.clock.now() >= Date.parse(this.context.deadline)) {
      throw new ConnectorError("deadline_exceeded", operationId);
    }
    const { params, cursor } = options;
    const limit =
      descriptor.pagination.mode === "single" ? undefined : (options.limit ?? MAX_LIMIT);
    const outcome = await this.host.client.read<unknown>(this.context, {
      operationId,
      target,
      ...(params === undefined ? {} : { params }),
      ...(limit === undefined ? {} : { limit }),
      ...(cursor === undefined || cursor === null ? {} : { cursor }),
    });
    const { provenance } = outcome;
    this.#requests += provenance.requests;
    if (outcome.status !== "ok" && outcome.status !== "partial") {
      // The client's reason names a rule. We name the operation, which is all a caller needs.
      const { code, retryAfterMs } = outcome.error;
      throw new ConnectorError(code, operationId, retryAfterMs);
    }
    if (outcome.status === "partial") this.miss(operationId, "incomplete");
    this.require(target);
    if (
      provenance.operationId !== descriptor.id ||
      provenance.operationVersion !== descriptor.version
    )
      throw new ConnectorError("malformed_response", "the answer names another operation");
    if (descriptor.pagination.mode === "single") requireProviderScope(this, target, outcome.data);
    this.#synthetic ||= provenance.evidenceClass === "synthetic";
    if (!isTimestamp(provenance.observedAt)) throw new ConnectorError("malformed_response", "time");
    // The oldest part decides how fresh the whole is.
    if (this.#observedAt === null || provenance.observedAt < this.#observedAt) {
      this.#observedAt = provenance.observedAt;
    }
    this.#requestIds.push(provenance.providerRequestId);
    this.#manifests.add(provenance.manifestDigest);
    this.#used.set(`${operationId} ${refKey(target)}`, { descriptor, target });
    this.#succeeded++;
    return { data: outcome.data, next: outcome.nextCursor, complete: outcome.status === "ok" };
  }

  /** Records that a part of the answer is not there, and why. */
  miss(part: string, why: string): void {
    this.#missing.push(`${part}: ${why}`.slice(0, 200));
  }

  isMissing(part: string, why = ""): boolean {
    return this.#missing.some((missing) => missing.startsWith(`${part}: ${why}`));
  }

  /** Runs one of several independent parts. A failure costs that part and not the rest. */
  async part<T>(name: string, work: () => Promise<T>): Promise<T | null> {
    try {
      return await work();
    } catch (error) {
      const known = asConnectorError(error);
      this.#firstError ??= known;
      this.miss(name, known.code);
      return null;
    }
  }

  provenance(items: number | null, complete: boolean): Provenance {
    const [only = null, ...others] = this.#requestIds;
    const [manifest = null] = this.#manifests;
    const missing =
      this.#missing.length > 100
        ? [...this.#missing.slice(0, 99), "more parts are missing"]
        : complete || this.#missing.length > 0
          ? this.#missing
          : ["the whole answer"];
    return {
      operationId: this.#tool,
      operationVersion: 1,
      manifestDigest: this.#manifests.size === 1 ? manifest : null,
      evidenceClass: this.#synthetic || this.#succeeded === 0 ? "synthetic" : "observed",
      observedAt: this.#observedAt ?? new Date(this.host.clock.now()).toISOString(),
      // Page counts are left out, because they would show how much else the account holds.
      coverage: { complete, items, pages: null, missing },
      requests: this.#requests,
      providerRequestId: others.length === 0 ? only : null,
    };
  }

  async finish<T>({ data, items, next = null }: Answer<T>): Promise<Outcome<T>> {
    if (this.#succeeded === 0 && this.#firstError !== null) throw this.#firstError;
    for (const { descriptor, target } of this.#used.values()) await this.allow(descriptor, target);
    for (const { target } of this.#used.values()) if (target !== null) this.require(target);
    const complete = this.#missing.length === 0;
    const provenance = this.provenance(items, complete);
    return complete
      ? succeed(data, provenance, next)
      : partial(data, provenance, "some parts are missing", next);
  }
}

export const asConnectorError = (error: unknown): ConnectorError =>
  error instanceof ConnectorError
    ? error
    : new ConnectorError("internal_error", "unexpected fault");

export interface ListSpec<T> {
  operationId: string;
  /** What the request is about: an account, a zone, or the holder of the items. */
  target: ResourceRef;
  kind: ResourceKind;
  scopeAlias: string;
  params?: Params;
  /** The items of one provider page. */
  rows: (data: unknown) => unknown[];
  /** Where an item has the ID that the grant knows. Items that are not granted are dropped unread. */
  idPath: string;
  read: (item: unknown, ref: ResourceRef) => T;
  /** Looks for this one alone. */
  only?: ResourceRef;
}
export interface ListInput {
  filter?: string;
  limit?: number;
  cursor?: string;
}

/**
 * Reads provider pages until it has `limit` granted items, or all of them. The grant says what to
 * look for, so an account's other resources are neither returned nor counted, and reading stops
 * once nothing granted is left to find.
 */
export async function listGranted<T>(
  session: Session,
  spec: ListSpec<T>,
  asked: ListInput,
): Promise<Answer<T[]>> {
  const { host, context } = session;
  session.require(spec.target);
  const wanted = (
    spec.only === undefined
      ? host.directory.granted(context, spec.kind, spec.scopeAlias)
      : [spec.only]
  )
    .filter((ref) => asked.filter === undefined || ref.alias.includes(asked.filter))
    .toSorted((a, b) => (a.alias < b.alias ? -1 : 1));
  const binding = {
    context,
    operationId: spec.operationId,
    query: {
      target: refKey(spec.target),
      params: spec.params ?? null,
      filter: asked.filter ?? null,
    },
    revision: session.revision,
  };
  let page: string | null = null;
  // Whether some item had no ID. It could be any of those that are not found.
  let nameless = false;
  let left = new Map(wanted.map((ref) => [refKey(ref), ref]));
  if (asked.cursor !== undefined) {
    const state = host.cursors.open(binding, asked.cursor, host.clock.now());
    const [from, found, unread] = JSON.parse(state) as [string | null, number[], boolean];
    page = from;
    nameless = unread;
    const done = new Set(found);
    left = new Map(wanted.filter((_, i) => !done.has(i)).map((ref) => [refKey(ref), ref]));
  }
  const seal = (from: string | null): string => {
    const done = wanted.flatMap((ref, i) => (left.has(refKey(ref)) ? [] : [i]));
    return host.cursors.seal(binding, JSON.stringify([from, done, nameless]), host.clock.now());
  };
  const limit = asked.limit ?? DEFAULT_LIMIT;
  const found: T[] = [];
  const answer = (next: string | null) => ({ data: found, items: found.length, next });
  const visited = new Set<string | null>([page]);

  for (let pages = 0; left.size > 0; pages++) {
    if (pages === MAX_PAGES) {
      session.miss("rest of the list", "page budget");
      return answer(seal(page));
    }
    let reply: Reply;
    let items: unknown[];
    try {
      reply = await session.read(spec.operationId, spec.target, {
        ...(spec.params === undefined ? {} : { params: spec.params }),
        cursor: page,
      });
      items = spec.rows(reply.data);
    } catch (error) {
      if (pages === 0) throw error;
      session.miss("rest of the list", asConnectorError(error).code);
      return answer(seal(page));
    }
    for (const item of items) {
      const id = dig(item, spec.idPath);
      if (typeof id !== "string" || id === "") nameless = true;
      const ref = refOf(session, spec.kind, spec.scopeAlias, id);
      if (ref === null || !left.has(refKey(ref))) continue;
      if (found.length === limit) return answer(seal(page));
      left.delete(refKey(ref));
      try {
        requireProviderScope(session, spec.target, item);
        found.push(spec.read(item, ref));
      } catch (error) {
        session.miss(`${ref.kind}/${ref.alias}`, asConnectorError(error).code);
      }
    }
    if (reply.next === null && !reply.complete) return answer(null);
    if (reply.next === null) {
      // Only now is it certain that the provider did not list the rest.
      for (const ref of left.values()) {
        session.miss(`${ref.kind}/${ref.alias}`, nameless ? "malformed_response" : NOT_LISTED);
      }
      return answer(null);
    }
    if (visited.has(reply.next)) throw new ConnectorError("malformed_response", "pages repeat");
    visited.add(reply.next);
    page = reply.next;
    if (found.length === limit && left.size > 0) return answer(seal(page));
  }
  return answer(null);
}

/** What `coverage.missing` says of a granted resource that a complete list does not have. */
export const NOT_LISTED = "not in the provider's list";

/** One granted resource that the provider offers only through a list. */
export async function findOne<T>(
  session: Session,
  spec: Omit<ListSpec<T>, "only">,
  only: ResourceRef,
): Promise<T> {
  const { data } = await listGranted(session, { ...spec, only }, { limit: 1 });
  const [found] = data;
  if (found !== undefined) return found;
  const about = `${only.kind}/${only.alias}`;
  if (session.isMissing(about, NOT_LISTED)) throw new ConnectorError("not_found", about);
  // It was listed and could not be read, or an item without an ID may have been it.
  if (session.isMissing(about)) throw new ConnectorError("malformed_response", about);
  throw new ConnectorError("provider_unavailable", "the list could not be read to its end");
}

export interface RowsSpec<T> {
  operationId: string;
  target: ResourceRef;
  params?: Params;
  rows: (data: unknown) => unknown[];
  read: (item: unknown, position: number) => T;
  identity?: (item: T) => string;
  /** What one item is called when it cannot be used. */
  noun: string;
}

/** Lists what belongs to one granted resource, such as its deployments. One provider page a call. */
export async function listRows<T>(
  session: Session,
  spec: RowsSpec<T>,
  asked: Pick<ListInput, "limit" | "cursor">,
): Promise<Answer<T[]>> {
  const { host, context } = session;
  session.require(spec.target);
  const limit = asked.limit ?? DEFAULT_LIMIT;
  const binding = {
    context,
    operationId: spec.operationId,
    query: { target: refKey(spec.target), params: spec.params ?? null, limit },
    revision: session.revision,
  };
  type Position = [string | null, number, number, string | null, string[]];
  let [page, used, before, previousDigest, emitted]: Position = [null, 0, 0, null, []];
  if (asked.cursor !== undefined) {
    const state = host.cursors.open(binding, asked.cursor, host.clock.now());
    const position: unknown = JSON.parse(state);
    if (!Array.isArray(position) || position.length !== 5)
      throw new ConnectorError("cursor_invalid", "cursor position is stale");
    [page, used, before, previousDigest, emitted] = position as Position;
  }
  const reply = await session.read(spec.operationId, spec.target, {
    ...(spec.params === undefined ? {} : { params: spec.params }),
    limit,
    cursor: page,
  });
  const all = spec.rows(reply.data);
  const digest = structuredDigest("cloudflare/inventory-page/v1", all);
  if (used > 0 && previousDigest !== digest)
    throw new ConnectorError("cursor_invalid", "the provider page changed");
  const seen = new Set(emitted);
  let tooMany = false;
  const data: T[] = [];
  for (const [i, item] of all.slice(used, used + limit).entries()) {
    try {
      requireProviderScope(session, spec.target, item);
      const read = spec.read(item, before + used + i);
      if (spec.identity !== undefined) {
        const key = opaque("inventory-row", spec.identity(read));
        if (seen.has(key)) throw new ConnectorError("malformed_response", "duplicate identity");
        if (seen.size >= 200) {
          tooMany = true;
          break;
        }
        seen.add(key);
      }
      data.push(read);
    } catch (error) {
      session.miss(spec.noun, asConnectorError(error).code);
    }
  }
  if (tooMany) session.miss(spec.noun, "identity tracking limit");
  const end = used + limit;
  if (reply.next !== null && reply.next === page) {
    throw new ConnectorError("malformed_response", "pages repeat");
  }
  const state: Position | null = tooMany
    ? null
    : end < all.length
      ? [page, end, before, digest, [...seen]]
      : reply.next === null
        ? null
        : [reply.next, 0, before + all.length, null, [...seen]];
  const next =
    state === null ? null : host.cursors.seal(binding, JSON.stringify(state), host.clock.now());
  if (next !== null && next.length > 8192) {
    session.miss(spec.noun, "cursor size limit");
    return { data, items: data.length, next: null };
  }
  return {
    data,
    items: data.length,
    next,
  };
}

/** Every item of a short list, such as a zone's rulesets. */
export async function allRows(
  session: Session,
  operationId: string,
  target: ResourceRef,
  read: (data: unknown) => unknown[],
): Promise<unknown[]> {
  const found: unknown[] = [];
  const visited = new Set<string | null>([null]);
  let page: string | null = null;
  for (let pages = 0; pages < MAX_PAGES; pages++) {
    const reply = await session.read(operationId, target, { cursor: page });
    if (!reply.complete) {
      throw new ConnectorError("provider_unavailable", "the list could not be read to its end");
    }
    const items = read(reply.data);
    for (const item of items) requireProviderScope(session, target, item);
    found.push(...items);
    if (reply.next === null) return found;
    if (visited.has(reply.next)) throw new ConnectorError("malformed_response", "pages repeat");
    visited.add(reply.next);
    page = reply.next;
  }
  // Half a list would read as if the rest did not exist.
  throw new ConnectorError("provider_unavailable", "the list has too many pages");
}

/** Names a provider object that has no alias, such as one version. The ID cannot be read back. */
export const opaque = (kind: string, id: unknown): string => {
  if (typeof id !== "string" || id === "") {
    throw new ConnectorError("malformed_response", "an ID is missing");
  }
  return structuredDigest(`cloudflare/${kind}/v1`, id).slice(7, 23);
};
export const handle = text(/^[0-9a-f]{16}$/, 16);

export const LIST_PROPERTIES = {
  filter: { type: "string", pattern: "^[a-z0-9_-]+$", maxLength: 63 },
  limit: { type: "integer", minimum: 1, maximum: MAX_LIMIT },
  cursor: { type: "string", pattern: "^[A-Za-z0-9_-]+$", maxLength: 8192 },
} as const;
export const ALIAS = ALIAS_SCHEMA;

export interface Tool<I = unknown, O = unknown> {
  readonly name: string;
  readonly description: string;
  /** Operations the tool may use. */
  readonly operations: readonly string[];
  readonly inputSchema: Schema;
  readonly outputSchema: Schema;
  run(host: InventoryHost, context: Context, input: I): Promise<Outcome<O>>;
}

/** Checks the caller and the input before anything else, and the output after everything else. */
export function defineTool<I, O>(definition: {
  name: string;
  description: string;
  operations: readonly string[];
  properties: Record<string, Schema>;
  required?: readonly string[];
  output: Field<O>;
  run: (session: Session, input: I) => Promise<Answer<O>>;
}): Tool<I, O> {
  const inputSchema: Schema = {
    type: "object",
    additionalProperties: false,
    required: definition.required ?? [],
    properties: definition.properties,
  };
  const outputSchema = outcomeSchema(definition.output.schema);
  const checkInput = compileSchema<I>(inputSchema);
  const checkOutput = compileSchema<Outcome<O>>(outputSchema, "internal_error");
  const id = `inventory.${definition.name}`;
  return {
    name: definition.name,
    description: definition.description,
    operations: definition.operations,
    inputSchema,
    outputSchema,
    async run(host, context, input) {
      const session = new Session(host, context, id);
      try {
        requireContext(context);
        const answer = await definition.run(session, checkInput(input));
        return checkOutput(await session.finish(answer));
      } catch (error) {
        return fail(error, session.provenance(null, false));
      }
    },
  };
}

/** The reference for a provider ID in an answer, or null when it is not granted. */
export const refOf = (
  { host, context }: Session,
  kind: ResourceKind,
  scopeAlias: string,
  id: unknown,
): ResourceRef | null => {
  if (typeof id !== "string") return null;
  if (kind !== "zone") return host.directory.aliasOf(context, kind, scopeAlias, id);
  const zones = host.directory.granted(context, "zone", scopeAlias);
  return (
    zones.find((ref) => host.directory.resolve(context, ref)?.pathIds["zone_id"] === id) ?? null
  );
};

/** The account that holds a resource. A zone, and what is in it, names only the zone as scope. */
export function accountOf({ host, context }: Session, ref: ResourceRef): ResourceRef {
  const { directory } = host;
  const accounts = directory.granted(context, "account", null);
  const found = accounts.find(
    ({ alias }) =>
      alias === ref.scopeAlias ||
      directory.granted(context, "zone", alias).some((zone) => zone.alias === ref.scopeAlias),
  );
  if (found === undefined) throw new ConnectorError("policy_denied", "target is not granted");
  return found;
}

export const accountRef = (context: Context, alias: string): ResourceRef => ({
  kind: "account",
  alias,
  scopeAlias: alias,
  environment: context.environment,
});

/** The one granted resource with this alias, wherever it is held. Two of them are ambiguous. */
export function findGranted(session: Session, kind: ResourceKind, alias: string): ResourceRef {
  const found = session.host.directory
    .granted(session.context, kind, null)
    .filter((ref) => ref.alias === alias);
  const [ref] = found;
  if (ref === undefined || found.length > 1) {
    throw new ConnectorError("policy_denied", "target is not granted");
  }
  session.require(ref);
  return ref;
}

/** Refuses an answer about something other than what was asked for. */
export function requireSame(session: Session, target: ResourceRef, id: unknown): void {
  const scope = target.kind === "zone" ? accountOf(session, target).alias : target.scopeAlias;
  const found = refOf(session, target.kind, scope, id);
  if (found === null || refKey(found) !== refKey(target)) {
    throw new ConnectorError("malformed_response", "the answer is about another resource");
  }
}

/** An explicit owner from the provider must agree with the granted owner. */
function requireProviderScope(session: Session, target: ResourceRef, item: unknown): void {
  const ids = session.require(target);
  for (const [slot, echoed] of [
    ["account_id", dig(item, "account_id") ?? dig(item, "account.id")],
    ["zone_id", dig(item, "zone_id")],
  ] as const) {
    if (ids[slot] !== undefined && echoed !== undefined && echoed !== null && echoed !== ids[slot])
      throw new ConnectorError("malformed_response", "the answer is about another scope");
  }
}
