import {
  ConnectorError,
  type AliasDirectory,
  type Context,
  type OperationClient,
  type Outcome,
  type ResourceRef,
} from "../../core/contracts/index.ts";
import type { OperationManifest } from "../../core/operations/index.ts";
import type { ChangeKind, JsonObject, Observation, Reader, State } from "./model.ts";

const PAGE = 100;
/** A list longer than this is refused, because a partial one could hide a conflict. */
const MAX_PAGES = 20;

/** Runs code of a change kind. The message of an error it did not expect could hold anything. */
export async function contained<T>(what: string, run: () => T | Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ConnectorError) throw error;
    throw new ConnectorError("internal_error", what);
  }
}

/** Reads for one plan. Anything but a complete answer is an error. */
export class PlanReader implements Reader {
  readonly #client: OperationClient;
  readonly #directory: AliasDirectory;
  readonly #context: Context;
  readonly #kind: Pick<ChangeKind, "observers">;
  readonly #manifest: OperationManifest;
  readonly #reads = new Map<string, number>();
  #unverifiedOrigin = false;
  /** Turns true with the first answer that did not come from a fixture. */
  observed = false;

  constructor(
    client: OperationClient,
    directory: AliasDirectory,
    context: Context,
    kind: Pick<ChangeKind, "observers">,
    manifest: OperationManifest,
  ) {
    this.#client = client;
    this.#directory = directory;
    this.#context = context;
    this.#kind = kind;
    this.#manifest = manifest;
  }

  get environment() {
    return this.#context.environment;
  }

  /** The reviewed read descriptors used to obtain this observation. */
  receiptOrigin() {
    if (this.#unverifiedOrigin)
      throw new ConnectorError(
        "malformed_response",
        "the observation names another operation or manifest",
      );
    if (this.#reads.size === 0)
      throw new ConnectorError(
        "malformed_response",
        "verification requires a provider observation",
      );
    return {
      readManifest: this.#manifest.digest,
      reads: [...this.#reads]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([operationId, operationVersion]) => ({ operationId, operationVersion })),
    };
  }

  async read(operationId: string, target: ResourceRef, params: JsonObject = {}): Promise<unknown> {
    const descriptor = this.#manifest.get(operationId).descriptor;
    const isList = descriptor.pagination.mode !== "single";
    const items: unknown[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const outcome: Outcome<unknown> = await this.#client.read(this.#context, {
        ...{ operationId, target, params },
        ...(cursor === null ? {} : { cursor }),
        ...(isList ? { limit: PAGE } : {}),
      });
      this.observed ||= outcome.provenance.evidenceClass === "observed";
      if (outcome.status !== "ok") {
        const code = outcome.status === "partial" ? "provider_unavailable" : outcome.error.code;
        throw new ConnectorError(code, `could not read ${operationId}`, outcome.error.retryAfterMs);
      }
      const { operationId: observedId, operationVersion, manifestDigest } = outcome.provenance;
      if (
        observedId !== operationId ||
        operationVersion !== descriptor.version ||
        manifestDigest !== this.#manifest.digest
      )
        this.#unverifiedOrigin = true;
      else this.#reads.set(operationId, descriptor.version);
      if (!isList) return outcome.data;
      items.push(...(outcome.data as unknown[]));
      cursor = outcome.nextCursor;
      if (cursor === null) return items;
    }
    throw new ConnectorError("response_too_large", `${operationId}: the list is too long`);
  }

  aliasOf(kind: ResourceRef["kind"], scopeAlias: string, providerId: string): string | null {
    return this.#directory.aliasOf(this.#context, kind, scopeAlias, providerId)?.alias ?? null;
  }

  async look(observer: string, target: ResourceRef): Promise<Observation> {
    const look = this.#kind.observers[observer];
    if (look === undefined) throw new ConnectorError("internal_error", "unknown observer");
    return contained(`the observer ${observer} failed`, () => look(this, target));
  }

  async observe(observer: string, target: ResourceRef): Promise<State> {
    return (await this.look(observer, target)).state;
  }
}
