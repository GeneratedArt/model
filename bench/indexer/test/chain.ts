import {
  abiEncode,
  ACTORS,
  ARTIST,
  eventTopic,
  type Operation,
  ProjectModel,
  toHex,
  traceOperations,
  ZERO_ADDRESS,
} from "@generatedart/bench-contracts";
import { sha256 } from "@generatedart/contracts";
import type { BlockHeader, Range, RawLog } from "../src/index.ts";

export const FACTORY = `0x${"0".repeat(35)}fac70`;
export const PROJECT = `0x${"0".repeat(34)}c0de01`;
export const START = 100;
export const [A = "", B = ""] = ACTORS;

export interface BlockPlan {
  ops: Operation[];
  /** Changes the block's hash, so the same height can hold different blocks. */
  salt: string;
}

export interface Chain {
  headers: BlockHeader[];
  logs: RawLog[];
  /** Independent expectation: the contract model after every operation. */
  model: ProjectModel;
}

const hex = (text: string): string => `0x${sha256(text).slice(7)}`;
const pad = (address: string): string => `0x${"0".repeat(24)}${address.slice(2)}`;
const uint = (n: bigint): string => toHex(abiEncode(["uint256"], [n]));

const mint = (sender: string): Operation => ({ kind: "mint", sender, value: 1n, prevrandao: 5n });
const move = (from: string, to: string, tokenId: bigint): Operation => ({
  kind: "transfer",
  sender: from,
  from,
  to,
  tokenId,
});
export const ops = { mint, move };

/** Builds blocks from `START`. The first creates the project, before its own operations. */
export function build(plan: BlockPlan[], chainId = 8453): Chain {
  const model = new ProjectModel({
    bundleCid: "synthetic",
    artist: ARTIST,
    editionSize: 1000n,
    price: 1n,
    deployBlock: BigInt(START),
  });
  const headers: BlockHeader[] = [];
  const logs: RawLog[] = [];
  let parentHash = hex("genesis");
  plan.forEach((block, i) => {
    const number = START + i;
    const hash = hex(`${chainId}:${parentHash}:${number}:${block.salt}`);
    headers.push({ chainId, number, hash, parentHash });
    parentHash = hash;
    let logIndex = 0;
    const emit = (tx: number, address: string, topics: string[], data = "0x"): void => {
      const txHash = hex(`${number}:${tx}`);
      const at = { chainId, blockNumber: number, blockHash: hash, txHash, logIndex: logIndex++ };
      logs.push({ ...at, address, topics, data });
    };
    if (i === 0) {
      const topics = [
        eventTopic("ProjectCreated(address,string,address)"),
        pad(PROJECT),
        pad(ARTIST),
      ];
      emit(-1, FACTORY, topics, toHex(abiEncode(["string"], ["synthetic"])));
    }
    block.ops.forEach((op, tx) => {
      const tokenId = op.kind === "transfer" ? op.tokenId : model.totalMinted;
      if (model.apply(op) !== null || op.kind === "setMetadata") return;
      const [from, to] = op.kind === "mint" ? [ZERO_ADDRESS, op.sender] : [op.from, op.to];
      const transfer = eventTopic("Transfer(address,address,uint256)");
      emit(tx, PROJECT, [transfer, pad(from), pad(to), uint(tokenId)]);
      if (op.kind === "mint") {
        const minted = eventTopic("Minted(address,uint256,bytes32)");
        emit(tx, PROJECT, [minted, pad(to), uint(tokenId)], model.hashes.get(tokenId) ?? "0x");
      }
    });
  });
  return { headers, logs, model };
}

/** What a node would return for an inclusive block range. */
export function range(chain: Chain, from: number, to: number): Range {
  const blocks = chain.headers.filter((h) => h.number >= from && h.number <= to);
  const hashes = new Set(blocks.map((b) => b.hash));
  return {
    chainId: chain.headers[0]?.chainId ?? 0,
    blocks,
    logs: chain.logs.filter((l) => hashes.has(l.blockHash)),
  };
}

export function randomPlan(seed: number, blocks: number, salt: string): BlockPlan[] {
  const all = traceOperations(seed, blocks * 3, 1n);
  return Array.from({ length: blocks }, (_, i) => ({ ops: all.slice(i * 3, i * 3 + 3), salt }));
}

export const quiet = (count: number, salt = "a"): BlockPlan[] =>
  Array.from({ length: count }, () => ({ ops: [], salt }));
