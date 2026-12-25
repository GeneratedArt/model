import type { Point } from "./fields.ts";

/** One step of an elementary cellular automaton on a ring. */
export function elementaryStep(rule: number, row: readonly number[]): number[] {
  const n = row.length;
  return row.map((c, i) => {
    const left = row[(i + n - 1) % n] ?? 0;
    const right = row[(i + 1) % n] ?? 0;
    return (rule >> (left * 4 + c * 2 + right)) & 1;
  });
}

/** One step of Conway's Life on a torus, stored row by row. */
export function lifeStep(cells: Uint8Array, width: number): Uint8Array {
  const height = cells.length / width;
  const next = new Uint8Array(cells.length);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let n = 0;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          n += cells[((y + dy + height) % height) * width + ((x + dx + width) % width)] ?? 0;
        }
      }
      next[y * width + x] = n === 3 || (n === 2 && cells[y * width + x] === 1) ? 1 : 0;
    }
  }
  return next;
}

/** Rewrites every symbol at once. A symbol without a rule is kept. */
export function rewrite(axiom: string, rules: Readonly<Record<string, string>>, n: number): string {
  let word = axiom;
  for (let i = 0; i < n; i += 1) word = Array.from(word, (s) => rules[s] ?? s).join("");
  return word;
}

/** Draws F, + (left) and - (right). Returns every vertex, starting at the origin. */
export function turtle(word: string, degrees: number, step = 1): Point[] {
  const points: Point[] = [[0, 0]];
  let [x, y, turns] = [0, 0, 0];
  for (const s of word) {
    if (s === "+") turns += 1;
    else if (s === "-") turns -= 1;
    else if (s === "F") {
      const angle = (turns * degrees * Math.PI) / 180;
      x += step * Math.cos(angle);
      y += step * Math.sin(angle);
      points.push([x, y]);
    }
  }
  return points;
}

export interface GrayScott {
  readonly du: number;
  readonly dv: number;
  readonly feed: number;
  readonly kill: number;
  readonly dt: number;
}
/** One explicit Euler step on a torus with unit spacing and a five-point Laplacian. */
export function grayScottStep(
  u: Float64Array,
  v: Float64Array,
  width: number,
  p: GrayScott,
): { u: Float64Array; v: Float64Array } {
  const height = u.length / width;
  const out = { u: new Float64Array(u.length), v: new Float64Array(v.length) };
  for (let i = 0; i < u.length; i += 1) {
    const x = i % width;
    const y = Math.floor(i / width);
    const near = [
      y * width + ((x + 1) % width),
      y * width + ((x + width - 1) % width),
      ((y + 1) % height) * width + x,
      ((y + height - 1) % height) * width + x,
    ];
    const lap = (f: Float64Array): number =>
      near.reduce((sum, k) => sum + (f[k] ?? 0), 0) - 4 * (f[i] ?? 0);
    const [a, b] = [u[i] ?? 0, v[i] ?? 0];
    const react = a * b * b;
    out.u[i] = a + p.dt * (p.du * lap(u) - react + p.feed * (1 - a));
    out.v[i] = b + p.dt * (p.dv * lap(v) + react - (p.feed + p.kill) * b);
  }
  return out;
}

export interface Boid {
  readonly at: Point;
  readonly velocity: Point;
}
/** One synchronous step. Neighbours are the boids within `radius`. */
export function flockStep(flock: readonly Boid[], radius: number, dt: number): Boid[] {
  return flock.map((b) => {
    const near = flock.filter(
      (o) => o !== b && Math.hypot(o.at[0] - b.at[0], o.at[1] - b.at[1]) < radius,
    );
    let [ax, ay] = [0, 0];
    for (const o of near) {
      const [dx, dy] = [o.at[0] - b.at[0], o.at[1] - b.at[1]];
      const d2 = Math.max(dx * dx + dy * dy, 1e-9);
      // Cohesion, alignment and separation, each relative to this boid.
      ax += (0.05 * dx + 0.1 * (o.velocity[0] - b.velocity[0]) - (0.2 * dx) / d2) / near.length;
      ay += (0.05 * dy + 0.1 * (o.velocity[1] - b.velocity[1]) - (0.2 * dy) / d2) / near.length;
    }
    const velocity: Point = [b.velocity[0] + ax * dt, b.velocity[1] + ay * dt];
    return { at: [b.at[0] + velocity[0] * dt, b.at[1] + velocity[1] * dt], velocity };
  });
}
