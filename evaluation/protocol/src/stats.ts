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
  const n = a + b;
  let term = 0.5 ** n;
  let tail = 0;
  for (let k = 0; k <= Math.min(a, b); k++) {
    tail += term;
    term = (term * (n - k)) / (k + 1);
  }
  return Math.min(1, 2 * tail);
}
