import { hashEncoded } from "./abi.ts";
import type { Hex } from "./keccak.ts";

/** Expected values computed from the specification in issue #31, never by calling a contract. */

export const BPS = 10_000n;
export const SHARES = { artist: 8_500n, platform: 1_000n, gallery: 500n } as const;
const MAX_UINT256 = (1n << 256n) - 1n;

/** keccak256(abi.encode(bundleCID, artist, block.number)), fixed at deployment. */
export function projectSeed(bundleCid: string, artist: string, deployBlock: bigint): Hex {
  return hashEncoded(["string", "address", "uint256"], [bundleCid, artist, deployBlock]);
}

/**
 * keccak256(abi.encode(projectSeed, tokenId, minter, prevrandao)). The last input is only known
 * once the block exists, so a token hash cannot be derived from a release alone.
 */
export function tokenHash(seed: string, tokenId: bigint, minter: string, prevrandao: bigint): Hex {
  return hashEncoded(
    ["bytes32", "uint256", "address", "uint256"],
    [seed, tokenId, minter, prevrandao],
  );
}

export interface Payout {
  artist: bigint;
  platform: bigint;
  gallery: bigint;
}

/**
 * One release of a splitter balance. Artist and gallery shares round down. The platform takes the
 * remainder, including every rounding residue. A zero balance has no payout and must revert.
 */
export function splitBalance(balance: bigint, hasGallery: boolean): Payout | "NothingToRelease" {
  if (balance < 0n) throw new RangeError("balance is negative");
  if (balance === 0n) return "NothingToRelease";
  const artist = (balance * SHARES.artist) / BPS;
  const gallery = hasGallery ? (balance * SHARES.gallery) / BPS : 0n;
  return { artist, gallery, platform: balance - artist - gallery };
}

/** ERC-2981 signal. It reports an amount. It never moves funds or proves a payment. */
export function royaltyAmount(salePrice: bigint, royaltyBps: bigint): bigint | "Overflow" {
  const product = salePrice * royaltyBps;
  return product > MAX_UINT256 ? "Overflow" : product / BPS;
}

export function tokenUri(bundleCid: string, metadataCid: string, tokenId: bigint): string {
  return `ipfs://${metadataCid === "" ? bundleCid : metadataCid}/${tokenId}.json`;
}

/** Decimal ETH text to wei without floating point. Rejects exponents and excess precision. */
export function etherToWei(text: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,18}))?$/.exec(text);
  if (match === null) throw new RangeError("not a plain decimal with at most 18 places");
  const [, whole = "0", fraction = ""] = match;
  return BigInt(whole) * 10n ** 18n + BigInt(fraction.padEnd(18, "0"));
}
