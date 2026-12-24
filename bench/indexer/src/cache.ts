import { type IndexState, supplyOf, type Token } from "./state.ts";

/** The chain-derived columns of the product's D1 tables. Everything else is not on chain. */
export interface CacheRows {
  projects: { slug: string; contract_address: string | null; minted_count: number }[];
  editions: { id: string; token_id: number; token_hash: string; owner_address: string }[];
}

export type DriftCode =
  | "project_missing"
  | "project_not_on_chain"
  | "contract_address_differs"
  | "minted_count_differs"
  | "edition_missing"
  | "edition_not_on_chain"
  | "edition_duplicated"
  | "token_id_differs"
  | "owner_differs"
  | "token_hash_placeholder"
  | "token_hash_differs"
  | "duplicate_slug_on_chain";

export interface Drift {
  code: DriftCode;
  subject: string;
  cached: string | null;
  derived: string | null;
}

/**
 * Rebuilds the cache from canonical events. An edition whose token hash is unresolved is listed
 * apart, because its column is NOT NULL and a stand-in value would look like a real hash.
 */
export function rebuildCache(state: IndexState): { rows: CacheRows; unresolved: string[] } {
  const editions: CacheRows["editions"] = [];
  const unresolved: string[] = [];
  for (const [id, token] of [...state.tokens].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (token.tokenHash === null) unresolved.push(id);
    else {
      editions.push({
        id,
        token_id: Number(token.tokenId),
        token_hash: token.tokenHash,
        owner_address: token.owner,
      });
    }
  }
  const projects = [...state.projects.values()]
    .map((p) => ({
      slug: p.slug,
      contract_address: p.address,
      minted_count: supplyOf(state, p.address),
    }))
    .sort((a, b) => (a.contract_address < b.contract_address ? -1 : 1));
  return { rows: { projects, editions }, unresolved };
}

/** Compares a cache with the chain. The chain-derived value is always the correct one. */
export function reportDrift(state: IndexState, cache: CacheRows): Drift[] {
  const drift: Drift[] = [];
  const add = (code: DriftCode, subject: string, cached: string | null, derived: string | null) => {
    drift.push({ code, subject, cached, derived });
  };
  const compareEdition = (id: string, row: CacheRows["editions"][number], token: Token): void => {
    if (String(row.token_id) !== token.tokenId) {
      add("token_id_differs", id, String(row.token_id), token.tokenId);
    }
    if (row.owner_address.toLowerCase() !== token.owner) {
      add("owner_differs", id, row.owner_address, token.owner);
    }
    if (!/^0x[0-9a-f]{64}$/i.test(row.token_hash)) {
      add("token_hash_placeholder", id, row.token_hash, token.tokenHash);
    } else if (row.token_hash.toLowerCase() !== token.tokenHash) {
      add("token_hash_differs", id, row.token_hash, token.tokenHash);
    }
  };
  const { rows } = rebuildCache(state);

  const bySlug = Map.groupBy(rows.projects, (p) => p.slug);
  for (const [slug, onChain] of bySlug) {
    const cached = cache.projects.find((p) => p.slug === slug);
    const [project] = onChain;
    if (onChain.length > 1) add("duplicate_slug_on_chain", slug, null, String(onChain.length));
    else if (project === undefined) continue;
    else if (cached === undefined) add("project_missing", slug, null, project.contract_address);
    else {
      if (cached.contract_address?.toLowerCase() !== project.contract_address) {
        const { contract_address: address } = cached;
        add("contract_address_differs", slug, address, project.contract_address);
      }
      if (cached.minted_count !== project.minted_count) {
        const count = String(cached.minted_count);
        add("minted_count_differs", slug, count, String(project.minted_count));
      }
    }
  }
  for (const { slug, contract_address: address } of cache.projects) {
    // A row without an address is a draft that never claimed to be on chain.
    if (address !== null && !bySlug.has(slug)) add("project_not_on_chain", slug, address, null);
  }

  // Two rows whose IDs differ only by case name one token, and each has to be right.
  const cached = Map.groupBy(cache.editions, (e) => e.id.toLowerCase());
  for (const [id, token] of state.tokens) {
    const own = cached.get(id) ?? [];
    if (own.length === 0) add("edition_missing", id, null, token.owner);
    if (own.length > 1) add("edition_duplicated", id, String(own.length), "1");
    for (const row of own) compareEdition(id, row, token);
  }
  for (const [id, [row]] of cached) {
    if (!state.tokens.has(id)) add("edition_not_on_chain", id, row?.owner_address ?? null, null);
  }
  return drift.sort((a, b) => (a.subject + a.code < b.subject + b.code ? -1 : 1));
}
