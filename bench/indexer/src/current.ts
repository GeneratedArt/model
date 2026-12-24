import { ZERO_ADDRESS } from "@generatedart/bench-contracts";
import type { CacheRows } from "./cache.ts";
import { decodeLog, type RawLog } from "./logs.ts";
import { chunks } from "./state.ts";

/** What the indexer at website 363e142 can see. `read` null means the contract call failed. */
export interface CurrentSource {
  head: number;
  logs: RawLog[];
  read: (contract: string, tokenId: string) => string | null;
  /** Throws to stand for an RPC failure in one chunk. */
  onChunk?: (from: number, to: number) => void;
}

/**
 * A model of `workers/indexer/src/index.ts` at that revision, kept for comparison only. The recorded
 * run of the real Worker is in `research/product-map`, and a test holds this model to it.
 */
export class CurrentIndexer {
  readonly cache: CacheRows;
  watermark: number | null = null;
  private readonly factory: string;

  constructor(factory: string, slugs: string[]) {
    this.factory = factory;
    this.cache = {
      projects: slugs.map((slug) => ({ slug, contract_address: null, minted_count: 0 })),
      editions: [],
    };
  }

  private chunk(source: CurrentSource, from: number, to: number): void {
    source.onChunk?.(from, to);
    const logs = source.logs.filter((l) => l.blockNumber >= from && l.blockNumber <= to);
    const events = logs.map((l) => ({ address: l.address, event: decodeLog(l) }));
    for (const { address, event } of events) {
      if (address !== this.factory || event?.name !== "ProjectCreated") continue;
      const project = this.cache.projects.find((p) => p.slug === event.slug);
      if (project !== undefined) project.contract_address = event.project;
    }
    for (const project of this.cache.projects) {
      for (const { address, event } of events) {
        if (address !== project.contract_address || event?.name !== "Transfer") continue;
        const id = `${address}:${event.tokenId}`;
        const row = this.cache.editions.find((e) => e.id === id);
        if (event.from !== ZERO_ADDRESS) {
          if (row !== undefined) row.owner_address = event.to;
          continue;
        }
        const hash = source.read(address, event.tokenId) ?? "0x";
        // The conflict clause updates the hash and leaves the owner. The count always rises.
        if (row !== undefined) row.token_hash = hash;
        else {
          this.cache.editions.push({
            id,
            token_id: Number(event.tokenId),
            token_hash: hash,
            owner_address: event.to,
          });
        }
        project.minted_count += 1;
      }
    }
  }

  backfill(source: CurrentSource, from: number, to: number): void {
    for (const [start, end] of chunks(from, to)) this.chunk(source, start, end);
    this.watermark = to;
  }

  tick(source: CurrentSource): void {
    const from = (this.watermark ?? source.head - 1000) + 1;
    if (from <= source.head) this.backfill(source, from, source.head);
  }
}
