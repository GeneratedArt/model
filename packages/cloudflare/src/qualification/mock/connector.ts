import {
  type AliasDirectory,
  type Clock,
  ConnectorError,
  type Context,
  type CredentialBroker,
  HttpFailure,
  type HttpPort,
  isAlias,
  type ResolvedTarget,
  type ResourceKind,
  type ResourceRef,
} from "../../core/contracts/index.ts";
import type { MockCloudflare } from "./environment.ts";
import { asFetch } from "./fetch.ts";
import { type JsonObject, text } from "./json.ts";
import { MockViolation, NoResponseError } from "./ports.ts";
import { type Account, EPOCH, type Zone, accountByAlias } from "./seed.ts";
import type { Kind } from "./store.ts";

// The connector's own ports (#66), answered by the synthetic provider.

/** The mock as the connector's network. `delivered` counts bytes the caller really read. */
export class MockHttpPort implements HttpPort {
  readonly synthetic = true;
  readonly delivered: number[] = [];
  readonly #fetch: typeof fetch;

  constructor(mock: MockCloudflare) {
    this.#fetch = asFetch(mock);
  }

  async send(
    request: Parameters<HttpPort["send"]>[0],
    signal: AbortSignal,
  ): ReturnType<HttpPort["send"]> {
    if (signal.aborted) throw new HttpFailure(false);
    let response: Response;
    try {
      const { url, method, headers, body } = request;
      response = await this.#fetch(url, { method, headers, body, signal });
    } catch (error) {
      if (error instanceof NoResponseError) throw new HttpFailure(true);
      // The mock's contract was broken. Hiding that as a network failure would excuse it.
      if (error instanceof MockViolation) throw error;
      throw new HttpFailure(true);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    const index = this.delivered.push(0) - 1;
    const count = (size: number): void => {
      this.delivered[index] = (this.delivered[index] ?? 0) + size;
    };
    return {
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: chunks(bytes, count),
    };
  }
}

/** Uneven pieces, so that a character can be split between two of them. */
async function* chunks(
  bytes: Uint8Array,
  count: (size: number) => void,
): AsyncGenerator<Uint8Array> {
  for (let start = 0, size = 7; start < bytes.length; start += size, size = 1021) {
    const piece = bytes.subarray(start, start + size);
    count(piece.length);
    yield await Promise.resolve(piece);
  }
}

/** The mock's virtual time as wall-clock time. */
export function connectorClock(mock: MockCloudflare): Clock {
  return {
    now: () => EPOCH + mock.clock.now(),
    after: (ms, run) => {
      const stop = new AbortController();
      mock.clock.sleep(Math.max(0, ms), stop.signal).then(run, () => undefined);
      return () => {
        stop.abort();
      };
    },
  };
}

/**
 * Signs with one fixture credential. The secret appears only in the header it returns. `rotate`
 * revokes the current generation at the provider and moves to the next one.
 */
export class MockBroker implements CredentialBroker {
  readonly #mock: MockCloudflare;
  readonly #alias: string;
  #generation = 1;
  #revoked = new AbortController();
  acquired = 0;

  constructor(mock: MockCloudflare, alias: string) {
    this.#mock = mock;
    this.#alias = alias;
  }

  rotate(): void {
    this.#mock.revoke(this.#alias, this.#generation);
    this.#generation += 1;
    this.#revoked.abort();
    this.#revoked = new AbortController();
  }

  acquire(): ReturnType<CredentialBroker["acquire"]> {
    let authorization: string;
    try {
      authorization = this.#mock.authorization(this.#alias, this.#generation);
    } catch {
      return Promise.reject(new ConnectorError("credential_unavailable", "no fixture credential"));
    }
    this.acquired += 1;
    return Promise.resolve({
      generation: `${this.#alias}-g${String(this.#generation)}`,
      revoked: this.#revoked.signal,
      sign: () => Promise.resolve({ authorization }),
    });
  }
}

interface Named {
  readonly store: Kind;
  /** The collection, for things the mock only lists. */
  readonly parent?: string;
  readonly name: string;
  readonly id: string;
  /** The placeholders in the manifest's paths that take this ID. */
  readonly slots: readonly string[];
  /** Another placeholder and the field for it. */
  readonly also?: readonly [slot: string, field: string];
}

const inItems = (parent: string, name: string, id: string, ...slots: string[]): Named => ({
  ...{ store: "item", parent, name, id, slots },
});

const NAMED: Partial<Record<ResourceKind, Named>> = {
  worker: { store: "worker", name: "id", id: "id", slots: ["script_name"] },
  d1_database: { store: "d1_database", name: "name", id: "uuid", slots: ["database_id"] },
  r2_bucket: { store: "r2_bucket", name: "name", id: "name", slots: ["bucket_name"] },
  kv_namespace: { store: "kv_namespace", name: "title", id: "id", slots: ["namespace_id"] },
  queue: { store: "queue", name: "queue_name", id: "queue_id", slots: ["queue_id"] },
  pages_project: { store: "pages_project", name: "name", id: "name", slots: ["project_name"] },
  dns_record: { store: "dns_record", name: "name", id: "id", slots: ["dns_record_id"] },
  zone_setting: { store: "zone_setting", name: "id", id: "id", slots: ["setting_id"] },
  ruleset: { store: "ruleset", name: "name", id: "id", slots: ["ruleset_id"] },
  // Builds knows a Worker by its tag.
  worker_build: {
    ...{ store: "worker", name: "id", id: "tag", slots: ["external_script_id"] },
    also: ["script_name", "id"],
  },
  durable_object_namespace: inItems("durable_object", "name", "id", "namespace_id"),
  access_app: inItems("access_app", "name", "id", "app_id"),
  vectorize_index: inItems("vectorize_index", "name", "name", "index_name"),
  workflow: inItems("workflow", "name", "name", "workflow_name"),
  ai_gateway: inItems("ai_gateway", "id", "id", "gateway_id"),
  gateway_rule: inItems("gateway_rule", "name", "id", "rule_id"),
  container: inItems("container", "name", "id", "application_id"),
  health_check: inItems("health_check", "name", "id", "healthcheck_id"),
  api_token: inItems("api_token", "name", "id", "token_id"),
};

const asAlias = (name: string): string => name.toLowerCase().replaceAll(/[^a-z0-9_-]+/gu, "-");

/**
 * Aliases for the seeded resources of the scopes a test grants. The alias of a resource is its
 * name in lower case, with `-` for anything else. A scope that is not granted resolves to null,
 * even though the mock knows it.
 */
export class MockDirectory implements AliasDirectory {
  readonly #mock: MockCloudflare;
  readonly #account: Account;
  readonly #zones: readonly Zone[];
  revision = "grant-1";

  constructor(mock: MockCloudflare, account: string, zones: readonly string[]) {
    this.#mock = mock;
    this.#account = accountByAlias(account);
    this.#zones = this.#account.zones.filter((zone) => zones.includes(zone.alias));
  }

  #scope(alias: string): { readonly ids: Record<string, string>; readonly parent: string } | null {
    const account = { account_id: this.#account.id };
    if (alias === this.#account.alias) return { ids: account, parent: "" };
    const zone = this.#zones.find((entry) => entry.alias === alias);
    return zone === undefined ? null : { ids: { zone_id: zone.id }, parent: zone.id };
  }

  #find(kind: Named, scope: string, wanted: (document: JsonObject) => boolean) {
    const parent = kind.parent ?? scope;
    return this.#mock.store
      .listLatest(kind.store, this.#account.alias, parent)
      .map((entry) => entry.document)
      .find(wanted);
  }

  resolve(_context: Context, ref: ResourceRef): ResolvedTarget | null {
    const scope = this.#scope(ref.scopeAlias);
    if (scope === null) return null;
    if (ref.kind === "account" || ref.kind === "zone") {
      const own = ref.alias === ref.scopeAlias && (ref.kind === "zone") === (scope.parent !== "");
      return own ? { pathIds: scope.ids, grantRevision: this.revision } : null;
    }
    const named = NAMED[ref.kind];
    if (named === undefined) return null;
    const document = this.#find(
      named,
      scope.parent,
      (entry) => asAlias(text(entry, named.name) ?? "") === ref.alias,
    );
    const id = text(document, named.id);
    if (id === undefined) return null;
    const pathIds = { ...scope.ids, ...Object.fromEntries(named.slots.map((slot) => [slot, id])) };
    if (named.also !== undefined) {
      const [slot, field] = named.also;
      pathIds[slot] = text(document, field) ?? "";
    }
    return { pathIds, grantRevision: this.revision };
  }

  aliasOf(
    context: Context,
    kind: ResourceKind,
    scopeAlias: string,
    providerId: string,
  ): ResourceRef | null {
    const scope = this.#scope(scopeAlias);
    if (scope === null) return null;
    const { environment } = context;
    // A zone is its own scope, but it is listed below its account.
    if (kind === "zone" && scopeAlias === this.#account.alias) {
      const alias = this.#zones.find(({ id }) => id === providerId)?.alias;
      return alias === undefined ? null : { kind, alias, scopeAlias: alias, environment };
    }
    if (kind === "account" || kind === "zone") {
      const id = kind === "account" ? scope.ids["account_id"] : scope.ids["zone_id"];
      return id === providerId ? { kind, alias: scopeAlias, scopeAlias, environment } : null;
    }
    const named = NAMED[kind];
    if (named === undefined) return null;
    const found = this.#find(named, scope.parent, (entry) => entry[named.id] === providerId);
    const alias = asAlias(text(found, named.name) ?? "");
    return isAlias(alias) ? { kind, alias, scopeAlias, environment } : null;
  }

  /** Every alias of a kind. An account's alias as scope also gives its zones. */
  granted(context: Context, kind: ResourceKind, scopeAlias: string | null): ResourceRef[] {
    const { environment } = context;
    const own = this.#account.alias;
    const zones = this.#zones.map(({ alias }) => alias);
    if (kind === "account" || kind === "zone") {
      if (scopeAlias !== null && scopeAlias !== own) return [];
      const aliases = kind === "account" ? [own] : zones;
      return aliases.map((alias) => ({ kind, alias, scopeAlias: alias, environment }));
    }
    const named = NAMED[kind];
    if (named === undefined) return [];
    return [own, ...zones]
      .filter((alias) => scopeAlias === null || alias === scopeAlias)
      .flatMap((alias) =>
        this.#mock.store
          .listLatest(named.store, own, named.parent ?? this.#scope(alias)?.parent ?? "")
          // Parents tell a zone's things from an account's, except in collections.
          .filter(() => named.parent === undefined || alias === own)
          .map(({ document }) => ({
            ...{ kind, alias: asAlias(text(document, named.name) ?? ""), scopeAlias: alias },
            environment,
          })),
      );
  }

  /** For answers that give a name and no ID. */
  aliasOfName(
    context: Context,
    kind: ResourceKind,
    scopeAlias: string,
    name: string,
  ): ResourceRef | null {
    const found = this.granted(context, kind, scopeAlias).filter(
      ({ alias }) => alias === asAlias(name),
    );
    return found.length === 1 ? (found[0] ?? null) : null;
  }
}
