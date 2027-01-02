/** Bounded observation from the evaluator. Call with captured points, without invoking a generator. */
export function observePointDistribution(
  points: readonly (readonly [number, number])[],
  intent: "fixed" | "stochastic",
) {
  if (
    points.length < 32 ||
    points.length > 512 ||
    points.some(
      (point) =>
        !Array.isArray(point) ||
        (point.length as number) !== 2 ||
        point.some((coordinate) => !Number.isFinite(coordinate) || Math.abs(coordinate) > 1e6),
    )
  )
    throw new Error("invalid-point-observation");

  let real = 0;
  let imaginary = 0;
  let minimum = Infinity;
  for (const [index, point] of points.entries()) {
    let distance = Infinity;
    let angle = 0;
    for (const [otherIndex, other] of points.entries()) {
      if (otherIndex === index) continue;
      const dx = other[0] - point[0];
      const dy = other[1] - point[1];
      const squared = dx * dx + dy * dy;
      if (squared === 0) throw new Error("duplicate-point");
      if (squared < distance) {
        distance = squared;
        angle = Math.atan2(dy, dx);
      }
    }
    if (!Number.isFinite(distance)) throw new Error("duplicate-point");
    minimum = Math.min(minimum, distance);
    // The fourth circular moment is high when nearest neighbours share perpendicular axes.
    // It is invariant to a rotation of the entire point set.
    real += Math.cos(4 * angle);
    imaginary += Math.sin(4 * angle);
  }
  const directionalOrder = Math.hypot(real, imaginary) / points.length;
  return {
    method: "nearest-neighbour-fourth-moment/v1",
    points: points.length,
    minimumSeparation: Math.sqrt(minimum),
    directionalOrder,
    indication:
      intent === "fixed"
        ? "fixed-pattern"
        : directionalOrder >= 0.75
          ? "lattice-like"
          : "no-axis-concentration",
    qualificationAuthorized: false,
  } as const;
}
