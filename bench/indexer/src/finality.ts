import { IndexError } from "./errors.ts";
import { checkpointOf, type IndexState, tokenKey } from "./state.ts";

/**
 * Version 1 accepts only the node's own `safe` and `finalized` block tags, with the block hash.
 * Counting confirmations is not evidence of finality on a rollup, so it has no field here.
 */
export const FINALITY_POLICY = "base-finality/v1";

export type Finality = "provisional" | "safe" | "finalized";

export interface FinalityEvidence {
  policy: string;
  chainId: number;
  tag: "safe" | "finalized";
  number: number;
  hash: string;
}

/** Highest height covered by each tag. Evidence that does not match this chain is refused. */
export function finalityHeights(
  state: IndexState,
  evidence: readonly FinalityEvidence[],
): { safe: number; finalized: number } {
  const heights = { safe: -1, finalized: -1 };
  for (const e of evidence) {
    if (e.chainId !== state.chainId) throw new IndexError("chain_mismatch", e.hash);
    if (e.policy !== FINALITY_POLICY) throw new IndexError("finality_violation", "policy");
    const block = state.blocks[e.number - state.startBlock];
    // The block may simply not be indexed yet. It then says nothing about indexed blocks.
    if (block === undefined) continue;
    if (block.hash !== e.hash) throw new IndexError("finality_violation", e.hash);
    heights[e.tag] = Math.max(heights[e.tag], e.number);
  }
  return { finalized: heights.finalized, safe: Math.max(heights.safe, heights.finalized) };
}

const levelOf = (block: number, heights: { safe: number; finalized: number }): Finality =>
  block <= heights.finalized ? "finalized" : block <= heights.safe ? "safe" : "provisional";

export interface TokenReceipt {
  schema: "generatedart.token-receipt";
  version: 1;
  policy: string;
  chainId: number;
  contract: string;
  tokenId: string;
  mint: Finality;
  owner: string;
  /** Finality of the last ownership change. It can lag behind the mint. */
  ownership: Finality;
  tokenHash: string | null;
  checkpoint: { number: number; hash: string };
  /** True only when mint, ownership and token hash are all settled. */
  final: boolean;
  blockers: ("mint_not_final" | "ownership_not_final" | "token_hash_unresolved")[];
}

/** Null when the token is not in the index. That is not proof that it does not exist. */
export function tokenReceipt(
  state: IndexState,
  evidence: readonly FinalityEvidence[],
  contract: string,
  tokenId: string,
): TokenReceipt | null {
  const heights = finalityHeights(state, evidence);
  const token = state.tokens.get(tokenKey(contract.toLowerCase(), tokenId));
  const checkpoint = checkpointOf(state);
  if (token === undefined || checkpoint === null) return null;
  const mint = levelOf(token.mintBlock, heights);
  const ownership = levelOf(token.ownerBlock, heights);
  const blockers: TokenReceipt["blockers"] = [];
  if (mint !== "finalized") blockers.push("mint_not_final");
  if (ownership !== "finalized") blockers.push("ownership_not_final");
  if (token.tokenHash === null) blockers.push("token_hash_unresolved");
  return {
    schema: "generatedart.token-receipt",
    version: 1,
    policy: FINALITY_POLICY,
    chainId: state.chainId,
    contract: token.project,
    tokenId,
    mint,
    owner: token.owner,
    ownership,
    tokenHash: token.tokenHash,
    checkpoint,
    final: blockers.length === 0,
    blockers,
  };
}
