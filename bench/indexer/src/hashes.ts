import { type IndexState, tokenKey } from "./state.ts";

/** One `tokenHashes(tokenId)` call at a named block. */
export interface HashRead {
  chainId: number;
  contract: string;
  tokenId: string;
  blockHash: string;
  /** Null when the call failed. */
  value: string | null;
}

export type HashResolution =
  | { status: "resolved"; tokenHash: string; from: ("minted_event" | "contract_read")[] }
  | {
      status: "unresolved";
      reason: "token_unknown" | "no_evidence" | "read_failed" | "read_invalid" | "read_orphaned";
    }
  | { status: "conflicting"; values: string[] };

/**
 * Combines the `Minted` event with contract reads. A failed, empty or orphaned read never becomes a
 * value and never replaces one.
 */
export function resolveTokenHash(
  state: IndexState,
  contract: string,
  tokenId: string,
  reads: readonly HashRead[],
): HashResolution {
  const address = contract.toLowerCase();
  const token = state.tokens.get(tokenKey(address, tokenId));
  if (token === undefined) return { status: "unresolved", reason: "token_unknown" };
  const own = reads.filter(
    (r) =>
      r.chainId === state.chainId && r.contract.toLowerCase() === address && r.tokenId === tokenId,
  );
  const isCanonical = (hash: string): boolean =>
    state.blocks.some((b) => b.hash === hash && b.number >= token.mintBlock);
  const valid = own.filter(
    (r) =>
      r.value !== null &&
      /^0x[0-9a-f]{64}$/.test(r.value) &&
      // The mapping returns zero for a token that was not minted at that block.
      !/^0x0+$/.test(r.value) &&
      isCanonical(r.blockHash),
  );
  const values = [...new Set([token.tokenHash, ...valid.map((r) => r.value)])].filter(
    (v) => v !== null,
  );
  const [value] = values;
  if (values.length > 1) return { status: "conflicting", values: values.sort() };
  if (value !== undefined) {
    const from: ("minted_event" | "contract_read")[] = [];
    if (token.tokenHash !== null) from.push("minted_event");
    if (valid.length > 0) from.push("contract_read");
    return { status: "resolved", tokenHash: value, from };
  }
  if (own.length === 0) return { status: "unresolved", reason: "no_evidence" };
  if (own.every((r) => r.value === null)) return { status: "unresolved", reason: "read_failed" };
  const answered = own.filter((r) => r.value !== null);
  const orphaned = answered.every((r) => !isCanonical(r.blockHash));
  return { status: "unresolved", reason: orphaned ? "read_orphaned" : "read_invalid" };
}
