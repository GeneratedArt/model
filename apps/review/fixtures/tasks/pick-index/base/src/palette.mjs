/** Mulberry32. The same seed always gives the same sequence. */
export function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Picks one of `length` positions from a number in [0, 1). */
export function pickIndex(value, length) {
  if (!Number.isInteger(length) || length < 1) throw new RangeError("length must be positive");
  return Math.round(value * length);
}
