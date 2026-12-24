import { fromHex, type Hex, keccak256, toHex } from "./keccak.ts";

export type AbiType = "address" | "bytes32" | "string" | "uint256";
export type AbiValue = bigint | string;

const MAX_UINT256 = (1n << 256n) - 1n;

export function word(value: bigint): Uint8Array {
  if (value < 0n || value > MAX_UINT256) throw new RangeError("value does not fit in uint256");
  return fromHex(`0x${value.toString(16).padStart(64, "0")}`);
}

export function isAddress(value: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(value);
}

/** Standard Solidity ABI encoding, `abi.encode`, for the types these contracts hash and log. */
export function abiEncode(types: AbiType[], values: AbiValue[]): Uint8Array {
  if (types.length !== values.length) throw new Error("type and value counts differ");
  const heads: Uint8Array[] = [];
  const tails: Uint8Array[] = [];
  let tailOffset = types.length * 32;
  types.forEach((type, i) => {
    const value = values[i];
    if (type === "uint256") {
      if (typeof value !== "bigint") throw new TypeError("uint256 needs a bigint");
      heads.push(word(value));
      return;
    }
    if (typeof value !== "string") throw new TypeError(`${type} needs a string`);
    if (type === "address") {
      if (!isAddress(value)) throw new TypeError("not an address");
      heads.push(word(BigInt(value)));
    } else if (type === "bytes32") {
      if (!/^0x[0-9a-fA-F]{64}$/.test(value)) throw new TypeError("not 32 bytes");
      heads.push(fromHex(value));
    } else {
      const bytes = new TextEncoder().encode(value);
      const padded = new Uint8Array(Math.ceil(bytes.length / 32) * 32);
      padded.set(bytes);
      const tail = Buffer.concat([word(BigInt(bytes.length)), padded]);
      heads.push(word(BigInt(tailOffset)));
      tails.push(tail);
      tailOffset += tail.length;
    }
  });
  return new Uint8Array(Buffer.concat([...heads, ...tails]));
}

export function hashEncoded(types: AbiType[], values: AbiValue[]): Hex {
  return keccak256(abiEncode(types, values));
}

/** Four-byte selector of `name(type,…)`. */
export function selector(signature: string): Hex {
  return toHex(fromHex(keccak256(signature)).slice(0, 4));
}

/** topic0 of a non-anonymous event. */
export function eventTopic(signature: string): Hex {
  return keccak256(signature);
}

/** ERC-165 interface ID: the XOR of its function selectors. */
export function interfaceId(signatures: string[]): Hex {
  const id = signatures.reduce((acc, s) => acc ^ BigInt(selector(s)), 0n);
  return `0x${id.toString(16).padStart(8, "0")}`;
}
