/**
 * Keccak-256 as Ethereum uses it, written from FIPS 202 with the original 0x01 padding.
 * Deliberately not taken from a web3 library, so it can check one. The tests validate the same
 * permutation against Node's SHA3-256, which differs only in the padding byte.
 */
const MASK = (1n << 64n) - 1n;
const RATE = 136;

const ROUND_CONSTANTS: bigint[] = [];
const ROTATIONS: number[] = new Array<number>(25).fill(0);
{
  // Round constants come from the degree-8 LFSR in FIPS 202, 3.2.5.
  let lfsr = 1;
  for (let round = 0; round < 24; round++) {
    let constant = 0n;
    for (let j = 0; j <= 6; j++) {
      if ((lfsr & 1) === 1) constant |= 1n << BigInt((1 << j) - 1);
      lfsr = (lfsr & 0x80) === 0 ? lfsr << 1 : ((lfsr << 1) ^ 0x171) & 0xff;
    }
    ROUND_CONSTANTS.push(constant);
  }
  let [x, y] = [1, 0];
  for (let t = 0; t < 24; t++) {
    ROTATIONS[x + 5 * y] = (((t + 1) * (t + 2)) / 2) % 64;
    [x, y] = [y, (2 * x + 3 * y) % 5];
  }
}

const rotl = (v: bigint, n: number): bigint =>
  n === 0 ? v : ((v << BigInt(n)) | (v >> BigInt(64 - n))) & MASK;

function permute(state: bigint[]): void {
  const at = (i: number): bigint => state[i] ?? 0n;
  for (const constant of ROUND_CONSTANTS) {
    const parity = [0, 1, 2, 3, 4].map(
      (x) => at(x) ^ at(x + 5) ^ at(x + 10) ^ at(x + 15) ^ at(x + 20),
    );
    for (let i = 0; i < 25; i++) {
      const x = i % 5;
      state[i] = at(i) ^ (parity[(x + 4) % 5] ?? 0n) ^ rotl(parity[(x + 1) % 5] ?? 0n, 1);
    }
    const moved = new Array<bigint>(25).fill(0n);
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) {
        moved[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(at(x + 5 * y), ROTATIONS[x + 5 * y] ?? 0);
      }
    }
    for (let i = 0; i < 25; i++) {
      const row = i - (i % 5);
      const next = (n: number): bigint => moved[row + ((i + n) % 5)] ?? 0n;
      state[i] = (moved[i] ?? 0n) ^ (~next(1) & MASK & next(2));
    }
    state[0] = at(0) ^ constant;
  }
}

/** The 256-bit sponge with a chosen domain byte: 0x01 for Keccak, 0x06 for SHA-3. */
export function sponge256(data: Uint8Array, domain: number): Uint8Array {
  const padded = new Uint8Array((Math.floor(data.length / RATE) + 1) * RATE);
  padded.set(data);
  padded[data.length] = domain;
  padded[padded.length - 1] = (padded[padded.length - 1] ?? 0) | 0x80;
  const view = new DataView(padded.buffer);
  const state = new Array<bigint>(25).fill(0n);
  for (let block = 0; block < padded.length; block += RATE) {
    for (let i = 0; i < RATE / 8; i++) {
      state[i] = (state[i] ?? 0n) ^ view.getBigUint64(block + i * 8, true);
    }
    permute(state);
  }
  const out = new DataView(new ArrayBuffer(32));
  for (let i = 0; i < 4; i++) out.setBigUint64(i * 8, state[i] ?? 0n, true);
  return new Uint8Array(out.buffer);
}

export type Hex = `0x${string}`;

export function toHex(bytes: Uint8Array): Hex {
  return `0x${Buffer.from(bytes).toString("hex")}`;
}

export function fromHex(hex: string): Uint8Array {
  if (!/^0x(?:[0-9a-fA-F]{2})*$/.test(hex)) throw new Error("not a hex byte string");
  return new Uint8Array(Buffer.from(hex.slice(2), "hex"));
}

export function keccak256(data: Uint8Array | string): Hex {
  return toHex(sponge256(typeof data === "string" ? new TextEncoder().encode(data) : data, 0x01));
}
