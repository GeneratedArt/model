// Correct answers that differ from the library's. An oracle that rejects one asks for too much.
import { voronoi } from "../../src/library/index.ts";
import type { Random, Vec2 } from "../../src/library/index.ts";

/** Marsaglia's polar method. It draws again when a pair misses the disc or is exactly (0, 0). */
const polar =
  (random: Random): Random =>
  () => {
    for (;;) {
      const [x, y] = [2 * random() - 1, 2 * random() - 1];
      const s = x * x + y * y;
      if (s > 0 && s < 1) return x * Math.sqrt((-2 * Math.log(s)) / s);
    }
  };

/** A harmless extra vertex in the middle of every edge. */
const withMidpoints = (sites: Vec2[], width: number, height: number): Vec2[][] =>
  voronoi(sites, width, height).map((cell) =>
    cell.flatMap((p, i): Vec2[] => {
      const q = cell[(i + 1) % cell.length] ?? p;
      return [p, [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]];
    }),
  );

export default { "normal-variates": polar, voronoi: withMidpoints };
