/** Two-sided 95% Wilson score interval. Reported beside a gate and never used to pass one. */
export function wilson95(successes: number, total: number): { low: number; high: number } {
  if (
    !Number.isSafeInteger(successes) ||
    !Number.isSafeInteger(total) ||
    total < 1 ||
    successes < 0 ||
    successes > total
  ) {
    throw new RangeError("successes must be within a positive total");
  }
  const z = 1.959963984540054;
  const p = successes / total;
  const z2 = z * z;
  const centre = p + z2 / (2 * total);
  const margin = z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total));
  const scale = 1 + z2 / total;
  return {
    low: successes === 0 ? 0 : (centre - margin) / scale,
    high: successes === total ? 1 : (centre + margin) / scale,
  };
}

/** Exact two-sided sign test on the items where the two disagree. */
export function signTest(a: number, b: number): number {
  if (![a, b].every((n) => Number.isSafeInteger(n) && n >= 0) || a + b > 10_000) {
    throw new RangeError("counts must be whole numbers with a total of at most 10000");
  }
  // Whole-number arithmetic. In floating point, 0.5 ** n is 0 for a large n.
  const n = BigInt(a + b);
  let term = 1n;
  let tail = 0n;
  for (let k = 0n; k <= BigInt(Math.min(a, b)); k++) {
    tail += term;
    term = (term * (n - k)) / (k + 1n);
  }
  const scale = 1000n;
  return Math.min(1, Number((tail << (scale + 1n)) >> n) / 2 ** Number(scale));
}
