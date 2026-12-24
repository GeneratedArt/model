import { projectSeed, tokenHash, tokenUri } from "./oracle.ts";
import type { Hex } from "./keccak.ts";

export const ZERO_ADDRESS = `0x${"0".repeat(40)}`;

export type ProjectError =
  | "SoldOut()"
  | "WrongPrice()"
  | "NotOwner()"
  | "InvalidRecipient()"
  | "NotArtist()"
  | "AlreadyFinalized()";

export type Operation =
  | { kind: "mint"; sender: string; value: bigint; prevrandao: bigint }
  | { kind: "transfer"; sender: string; from: string; to: string; tokenId: bigint }
  | { kind: "setMetadata"; sender: string; cid: string };

export interface ProjectConfig {
  bundleCid: string;
  artist: string;
  editionSize: bigint;
  price: bigint;
  deployBlock: bigint;
}

/**
 * Reference state machine for one project. It states what the pinned contract is expected to do
 * and is replayed against the compiled contract by the Foundry suite.
 */
export class ProjectModel {
  readonly config: ProjectConfig;
  readonly seed: Hex;
  readonly owners = new Map<bigint, string>();
  readonly hashes = new Map<bigint, Hex>();
  metadataCid = "";
  /** Mint proceeds forwarded to the splitter. Royalties are separate and never counted here. */
  proceeds = 0n;

  constructor(config: ProjectConfig) {
    this.config = config;
    this.seed = projectSeed(config.bundleCid, config.artist, config.deployBlock);
  }

  get totalMinted(): bigint {
    return BigInt(this.owners.size);
  }

  balanceOf(owner: string): bigint {
    return BigInt([...this.owners.values()].filter((o) => o === owner).length);
  }

  tokenUri(tokenId: bigint): string {
    if (!this.owners.has(tokenId)) throw new Error("NONEXISTENT");
    return tokenUri(this.config.bundleCid, this.metadataCid, tokenId);
  }

  /** Applies an operation. Returns the expected custom error, or null when it succeeds. */
  apply(op: Operation): ProjectError | null {
    switch (op.kind) {
      case "mint": {
        if (this.totalMinted >= this.config.editionSize) return "SoldOut()";
        if (op.value !== this.config.price) return "WrongPrice()";
        const tokenId = this.totalMinted;
        this.owners.set(tokenId, op.sender);
        this.hashes.set(tokenId, tokenHash(this.seed, tokenId, op.sender, op.prevrandao));
        this.proceeds += op.value;
        return null;
      }
      case "transfer": {
        if (this.owners.get(op.tokenId) !== op.sender || op.from !== op.sender) return "NotOwner()";
        if (op.to === ZERO_ADDRESS) return "InvalidRecipient()";
        this.owners.set(op.tokenId, op.to);
        return null;
      }
      case "setMetadata": {
        if (op.sender !== this.config.artist) return "NotArtist()";
        if (this.metadataCid !== "") return "AlreadyFinalized()";
        this.metadataCid = op.cid;
        return null;
      }
    }
  }
}
