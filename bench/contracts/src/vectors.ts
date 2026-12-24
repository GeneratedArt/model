import { eventTopic, selector } from "./abi.ts";
import type { Hex } from "./keccak.ts";
import { type Operation, ProjectModel, ZERO_ADDRESS } from "./model.ts";
import { projectSeed, splitBalance, tokenHash } from "./oracle.ts";

/** Synthetic accounts. No key for any of them is used or known. */
export const ACTORS = [0xa1, 0xb2, 0xc3].map((n) => `0x${n.toString(16).padStart(40, "0")}`);
export const ARTIST = `0x${"0".repeat(36)}cafe`;

/** mulberry32. Test traces must not depend on Math.random. */
export function seededRandom(seed: number): () => number {
  let state = seed | 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** An operation mix that reaches every error path as well as successful transitions. */
export function traceOperations(seed: number, length: number, price: bigint): Operation[] {
  const random = seededRandom(seed);
  const pick = <T>(items: readonly T[], fallback: T): T =>
    items[Math.floor(random() * items.length)] ?? fallback;
  const someone = (): string => pick([...ACTORS, ARTIST], ARTIST);
  return Array.from({ length }, (_, i): Operation => {
    const roll = random();
    if (roll < 0.35) {
      const value = random() < 0.8 ? price : pick([0n, price - 1n, price + 1n], 0n);
      return {
        kind: "mint",
        sender: pick(ACTORS, ARTIST),
        value,
        prevrandao: BigInt(i) * 7919n + 1n,
      };
    }
    if (roll < 0.9) {
      const sender = someone();
      return {
        kind: "transfer",
        sender,
        from: random() < 0.9 ? sender : someone(),
        to: random() < 0.9 ? someone() : ZERO_ADDRESS,
        tokenId: BigInt(Math.floor(random() * 10)),
      };
    }
    return {
      kind: "setMetadata",
      sender: random() < 0.7 ? ARTIST : someone(),
      cid: pick(["", "bafySyntheticMetadata"], ""),
    };
  });
}

const HASH_CASES = [
  { bundleCid: "QmFakeCID", artist: ARTIST, block: 1n, tokenId: 0n, minter: 0, prevrandao: 123n },
  { bundleCid: "", artist: ZERO_ADDRESS, block: 0n, tokenId: 0n, minter: 1, prevrandao: 0n },
  {
    bundleCid: "bafybeiczsscdsbs7ffqz55asqdf3smv6klcw3gofszvwlyarci47bgf354",
    artist: ARTIST,
    block: 33_554_432n,
    tokenId: 0n,
    minter: 2,
    prevrandao: (1n << 256n) - 1n,
  },
];

const BALANCES = [0n, 1n, 2n, 3n, 19n, 20n, 9_999n, 10_000n, 10_001n, 10n ** 15n, 10n ** 27n + 7n];

/** Everything the Foundry suite compares against. Integers are decimal strings. */
export function buildVectors(): Record<string, unknown> {
  const hashes = HASH_CASES.map((c) => {
    const minter = ACTORS[c.minter] ?? ARTIST;
    const seed = projectSeed(c.bundleCid, c.artist, c.block);
    return {
      bundleCid: c.bundleCid,
      artist: c.artist,
      deployBlock: c.block.toString(),
      minter,
      prevrandao: c.prevrandao.toString(),
      projectSeed: seed,
      tokenHash: tokenHash(seed, c.tokenId, minter, c.prevrandao),
    };
  });

  const config = {
    bundleCid: "bafySyntheticBundle",
    artist: ARTIST,
    editionSize: 7n,
    price: 1_000n,
    deployBlock: 42n,
  };
  const model = new ProjectModel(config);
  const operations = traceOperations(20261224, 160, config.price);
  const expected = operations.map((op): Hex => {
    const error = model.apply(op);
    return error === null ? "0x00000000" : selector(error);
  });
  const KIND = { mint: 0, transfer: 1, setMetadata: 2 } as const;
  const ids = [...model.owners.keys()];
  return {
    schema: "generatedart.contract-vectors",
    version: 1,
    topics: {
      Transfer: eventTopic("Transfer(address,address,uint256)"),
      Minted: eventTopic("Minted(address,uint256,bytes32)"),
      ProjectCreated: eventTopic("ProjectCreated(address,string,address)"),
    },
    hashes,
    splits: BALANCES.flatMap((balance) =>
      [false, true].map((gallery) => {
        const payout = splitBalance(balance, gallery);
        const paid = payout === "NothingToRelease" ? null : payout;
        return {
          balance: balance.toString(),
          gallery,
          reverts: paid === null,
          artist: (paid?.artist ?? 0n).toString(),
          galleryShare: (paid?.gallery ?? 0n).toString(),
          platform: (paid?.platform ?? 0n).toString(),
        };
      }),
    ),
    trace: {
      bundleCid: config.bundleCid,
      artist: config.artist,
      editionSize: config.editionSize.toString(),
      price: config.price.toString(),
      deployBlock: config.deployBlock.toString(),
      kind: operations.map((op) => String(KIND[op.kind])),
      sender: operations.map((op) => op.sender),
      amount: operations.map((op) =>
        (op.kind === "mint" ? op.value : op.kind === "transfer" ? op.tokenId : 0n).toString(),
      ),
      prevrandao: operations.map((op) => (op.kind === "mint" ? op.prevrandao : 0n).toString()),
      from: operations.map((op) => (op.kind === "transfer" ? op.from : ZERO_ADDRESS)),
      to: operations.map((op) => (op.kind === "transfer" ? op.to : ZERO_ADDRESS)),
      text: operations.map((op) => (op.kind === "setMetadata" ? op.cid : "-")),
      // Left-aligned in bytes32 so Foundry can parse the array.
      expected: expected.map((e) => `${e}${"0".repeat(56)}`),
      final: {
        totalMinted: model.totalMinted.toString(),
        proceeds: model.proceeds.toString(),
        metadataCid: model.metadataCid,
        owners: ids.map((id) => model.owners.get(id)),
        hashes: ids.map((id) => model.hashes.get(id)),
        accounts: [...ACTORS, ARTIST],
        balances: [...ACTORS, ARTIST].map((a) => model.balanceOf(a).toString()),
      },
    },
  };
}
