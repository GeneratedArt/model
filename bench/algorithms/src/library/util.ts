export type Random = () => number;
export type Vec2 = readonly [number, number];
export type Vec3 = readonly [number, number, number];

/** Indexed read that fails loudly, so an off-by-one is an error and not `undefined`. */
export function at<T>(items: ArrayLike<T>, index: number): T {
  const item = items[index];
  if (item === undefined) throw new RangeError(`index ${index} of ${items.length}`);
  return item;
}

/** Rejects NaN, infinities and out-of-domain parameters before any loop depends on them. */
export function requireNumber(value: number, name: string, min: number, max = Infinity): void {
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new RangeError(`${name} must be a finite number from ${min} to ${max}`);
  }
}

export function requireInteger(value: number, name: string, min: number, max: number): void {
  requireNumber(value, name, min, max);
  if (!Number.isInteger(value)) throw new RangeError(`${name} must be an integer`);
}
