/**
 * The two seeded algorithms with an exact answer, written again in other arithmetic: BigInt for
 * the hashes and a closed form for the counter. Oracles use them to judge private seeds, for
 * which no stored vector can exist. They match the Python values in `fixtures/vectors.json`.
 */
const M32 = 0xffffffffn;
const wrap = (v: bigint) => v & M32;

/** Outputs as 32-bit integers. Divide by 2^32 for the uniform value. */
export function mulberry32Outputs(seed: number, count: number): number[] {
  return Array.from({ length: count }, (_, k) => {
    let z = wrap(BigInt(seed) + BigInt(k + 1) * 0x6d2b79f5n);
    z = wrap((z ^ (z >> 15n)) * (z | 1n));
    z ^= wrap(z + (z ^ (z >> 7n)) * (z | 61n));
    return Number(z ^ (z >> 14n));
  });
}

const DIRECTIONS = ["+0", "-0", "0+", "0-", "++", "-+", "+-", "--"];
const sign = (c: string | undefined) => (c === "+" ? 1 : c === "-" ? -1 : 0);

/** Sum over the four corners of weight times slope, as docs/methods.md defines it. */
export function gradientNoiseValue(seed: number, x: number, y: number): number {
  const weight = (d: number) => 1 - (6 * d ** 5 - 15 * d ** 4 + 10 * d ** 3);
  let sum = 0;
  for (const i of [Math.floor(x), Math.floor(x) + 1]) {
    for (const j of [Math.floor(y), Math.floor(y) + 1]) {
      let h = wrap(BigInt(i) * 374761393n + BigInt(j) * 668265263n + BigInt(seed));
      h = wrap((h ^ (h >> 13n)) * 1274126177n);
      const direction = DIRECTIONS[Number((h ^ (h >> 16n)) & 7n)] ?? "";
      const slope = sign(direction[0]) * (x - i) + sign(direction[1]) * (y - j);
      sum += weight(Math.abs(x - i)) * weight(Math.abs(y - j)) * slope;
    }
  }
  return sum;
}
