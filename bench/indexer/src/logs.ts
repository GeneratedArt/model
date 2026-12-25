import { eventTopic, isAddress, ZERO_ADDRESS } from "@generatedart/bench-contracts";
import { IndexError } from "./errors.ts";

export const CHAINS = { 8453: "base", 84532: "base-sepolia" } as const;
export type ChainId = keyof typeof CHAINS;

export interface BlockHeader {
  chainId: number;
  number: number;
  hash: string;
  parentHash: string;
}

/** A log as `eth_getLogs` returns it, with quantities already converted to numbers. */
export interface RawLog {
  chainId: number;
  address: string;
  topics: string[];
  data: string;
  blockNumber: number;
  blockHash: string;
  txHash: string;
  logIndex: number;
}

export type Event =
  | { name: "ProjectCreated"; project: string; slug: string; artist: string }
  | { name: "Transfer"; from: string; to: string; tokenId: string }
  | { name: "Minted"; minter: string; tokenId: string; tokenHash: string };

const TOPICS = {
  [eventTopic("ProjectCreated(address,string,address)")]: "ProjectCreated",
  [eventTopic("Transfer(address,address,uint256)")]: "Transfer",
  [eventTopic("Minted(address,uint256,bytes32)")]: "Minted",
} as const;

export function chainId(value: number): ChainId {
  if (!Object.hasOwn(CHAINS, value)) throw new IndexError("chain_unsupported", String(value));
  return value as ChainId;
}

/** A usable contract address. Zero and absent values are what an undeployed registry contains. */
export function contractAddress(value: string | null): string {
  if (value === null || value.toLowerCase() === ZERO_ADDRESS) {
    throw new IndexError("address_placeholder");
  }
  if (!isAddress(value)) throw new IndexError("address_invalid");
  return value.toLowerCase();
}

/**
 * Identity of a log. The block hash is part of it, so the same transaction included again after a
 * reorganisation is a different event, and the chain is part of it, so Base and Base Sepolia never
 * share one.
 */
export function eventKey(log: RawLog): string {
  return [log.chainId, log.blockHash, log.txHash, log.logIndex].join(":");
}

/** Null for an event this index does not use. Throws when a known event has the wrong shape. */
export function decodeLog(log: RawLog): Event | null {
  const [topic0 = "", ...topics] = log.topics;
  const name = Object.hasOwn(TOPICS, topic0) ? TOPICS[topic0] : undefined;
  if (name === undefined) return null;
  const fail = (): never => {
    throw new IndexError("log_malformed", eventKey(log));
  };
  if (![...log.topics].every((t) => /^0x[0-9a-f]{64}$/.test(t))) fail();
  if (!/^0x(?:[0-9a-f]{64})*$/.test(log.data)) fail();
  const words = log.data.slice(2).match(/.{64}/g) ?? [];
  const address = (topic: string | undefined): string => {
    if (topic?.startsWith(`0x${"0".repeat(24)}`) !== true) return fail();
    return `0x${topic.slice(26)}`;
  };
  const uint = (topic: string | undefined): string => BigInt(topic ?? fail()).toString();

  if (name === "Transfer") {
    if (topics.length !== 3 || words.length !== 0) fail();
    return { name, from: address(topics[0]), to: address(topics[1]), tokenId: uint(topics[2]) };
  }
  if (name === "Minted") {
    const [hash = ""] = words;
    if (topics.length !== 2 || words.length !== 1) fail();
    return { name, minter: address(topics[0]), tokenId: uint(topics[1]), tokenHash: `0x${hash}` };
  }
  const length = Number(BigInt(`0x${words[1] ?? "0"}`));
  if (topics.length !== 2 || BigInt(`0x${words[0] ?? "0"}`) !== 32n) fail();
  if (words.length !== 2 + Math.ceil(length / 32)) fail();
  const bytes = Buffer.from(words.slice(2).join(""), "hex");
  const slug = bytes.subarray(0, length).toString("utf8");
  if (bytes.subarray(length).some((b) => b !== 0)) fail();
  return { name, project: address(topics[0]), slug, artist: address(topics[1]) };
}
