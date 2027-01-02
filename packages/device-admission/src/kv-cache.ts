export interface KvCacheGeometry {
  readonly layers: number;
  readonly kvHeads: number;
  readonly headSize: number;
  readonly contextTokens: number;
  readonly sequences: number;
  /** Runtime allocation block size in tokens. */
  readonly blockTokens: number;
  readonly keyBits: number;
  readonly valueBits: number;
  /** Runtime-specific metadata, padding and allocator overhead, in addition to the payload. */
  readonly overheadBytes: number;
}

/** Full context per sequence, rounded up to runtime blocks. Unknown geometry cannot be estimated. */
export function estimateKvCache(input: KvCacheGeometry): number | null {
  const {
    layers,
    kvHeads,
    headSize,
    contextTokens,
    sequences,
    blockTokens,
    keyBits,
    valueBits,
    overheadBytes,
  } = input;
  if (
    ![layers, kvHeads, headSize, contextTokens, sequences, blockTokens, keyBits, valueBits].every(
      (n) => Number.isSafeInteger(n) && n > 0,
    ) ||
    !Number.isSafeInteger(overheadBytes) ||
    overheadBytes < 0
  )
    return null;
  const block = BigInt(blockTokens);
  const tokens = ((BigInt(contextTokens) + block - 1n) / block) * block;
  const elements = BigInt(layers) * BigInt(kvHeads) * BigInt(headSize) * tokens * BigInt(sequences);
  // Key and value tensors can have different encodings and must each occupy whole bytes.
  const storage = (bits: number) => (elements * BigInt(bits) + 7n) / 8n;
  const bytes = storage(keyBits) + storage(valueBits) + BigInt(overheadBytes);
  return bytes <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(bytes) : null;
}
