import { clone, type JsonObject } from "./json.ts";
import type { Clock } from "./ports.ts";

export type Kind =
  | "zone"
  | "zone_setting"
  | "dns_record"
  | "worker"
  | "worker_version"
  | "worker_deployment"
  | "worker_route"
  | "worker_domain"
  | "worker_secret"
  | "d1_database"
  | "d1_bookmark"
  | "r2_bucket"
  | "r2_object"
  | "kv_namespace"
  | "kv_key"
  | "queue"
  | "queue_consumer"
  | "pages_project"
  | "pages_deployment"
  | "ruleset"
  | "audit_event"
  /** Something that is only listed, read and replaced. Its parent names the collection. */
  | "item";

/**
 * Cloudflare documents these as strongly consistent, so the store refuses to delay them. A test
 * that relied on a stale R2 read would be testing something that cannot happen.
 */
const STRONG: ReadonlySet<Kind> = new Set(["r2_bucket", "r2_object"]);

export interface Resource {
  readonly kind: Kind;
  /** The account alias, `alpha` or `beta`. */
  readonly account: string;
  /** What the resource belongs to: a zone ID, a Worker name, a bucket name, or `""`. */
  readonly parent: string;
  readonly key: string;
  /** Goes up by one with each write to this key. */
  readonly revision: number;
  readonly document: JsonObject;
}

interface Entry {
  readonly revision: number;
  readonly document: JsonObject | null;
  readonly visibleAt: number;
}

export interface Address {
  readonly kind: Kind;
  readonly account: string;
  readonly parent: string;
  readonly key: string;
}

/** Every version of every resource, with the time at which reads begin to see it. */
export class Store {
  readonly #clock: Clock;
  readonly #delays = new Map<Kind, number>();
  readonly #records = new Map<string, { readonly address: Address; readonly entries: Entry[] }>();

  constructor(clock: Clock, delays: Partial<Record<Kind, number>> = {}) {
    this.#clock = clock;
    for (const [kind, delay] of Object.entries(delays) as [Kind, number][]) {
      if (STRONG.has(kind) && delay > 0) {
        throw new RangeError(`${kind} is strongly consistent and cannot be delayed`);
      }
      this.#delays.set(kind, delay);
    }
  }

  /** Load starting state. It is visible from time zero. */
  seed(address: Address, document: JsonObject): void {
    const id = identity(address);
    if (this.#records.has(id)) throw new Error(`the seed repeats a ${address.kind}`);
    this.#records.set(id, {
      address,
      entries: [{ revision: 1, document: clone(document), visibleAt: 0 }],
    });
  }

  put(address: Address, document: JsonObject | null): void {
    const id = identity(address);
    const record = this.#records.get(id) ?? { address, entries: [] };
    this.#records.set(id, record);
    const last = record.entries.at(-1);
    const visibleAt = Math.max(
      this.#clock.now() + (this.#delays.get(address.kind) ?? 0),
      last?.visibleAt ?? 0,
    );
    record.entries.push({
      revision: (last?.revision ?? 0) + 1,
      document: document === null ? null : clone(document),
      visibleAt,
    });
  }

  /** What an API read sees. `age` looks further into the past, for a stale read. */
  read(address: Address, age = 0): Resource | undefined {
    const record = this.#records.get(identity(address));
    if (record === undefined) return undefined;
    return resolve(record.address, seenAt(record.entries, this.#clock.now() - age));
  }

  /** The true latest state, whether or not reads can see it yet. For test oracles only. */
  latest(address: Address): Resource | undefined {
    const record = this.#records.get(identity(address));
    if (record === undefined) return undefined;
    return resolve(record.address, record.entries.at(-1));
  }

  /** Resources of one kind in the order they were first written. */
  list(kind: Kind, account: string, parent: string, age = 0): Resource[] {
    return this.#select(kind, account, parent, (address) => this.read(address, age));
  }

  listLatest(kind: Kind, account: string, parent: string): Resource[] {
    return this.#select(kind, account, parent, (address) => this.latest(address));
  }

  /** Every write to a key, including deletions. For test oracles only. */
  writes(address: Address): number {
    return this.#records.get(identity(address))?.entries.length ?? 0;
  }

  /** The true latest state of everything, for comparison before and after a test. */
  snapshot(): Resource[] {
    const found: Resource[] = [];
    for (const { address } of this.#records.values()) {
      const resource = this.latest(address);
      if (resource !== undefined) found.push(resource);
    }
    return found;
  }

  #select(
    kind: Kind,
    account: string,
    parent: string,
    pick: (address: Address) => Resource | undefined,
  ): Resource[] {
    const found: Resource[] = [];
    for (const { address } of this.#records.values()) {
      if (address.kind !== kind || address.account !== account || address.parent !== parent) {
        continue;
      }
      const resource = pick(address);
      if (resource !== undefined) found.push(resource);
    }
    return found;
  }
}

function identity(address: Address): string {
  return JSON.stringify([address.kind, address.account, address.parent, address.key]);
}

function seenAt(entries: readonly Entry[], time: number): Entry | undefined {
  // Starting state is always visible, however old a stale read is.
  return entries.findLast((entry) => entry.visibleAt <= Math.max(time, 0));
}

function resolve(address: Address, entry: Entry | undefined): Resource | undefined {
  if (entry?.document == null) return undefined;
  return { ...address, revision: entry.revision, document: clone(entry.document) };
}
