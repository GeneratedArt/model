import { at, requireInteger, requireNumber } from "./util.ts";
import type { Random, Vec2 } from "./util.ts";

/**
 * Iterations of z → z² + c from 0 until |z| > 2, or `limit` if that never happens.
 * z after the first iteration is c itself, so |c| > 2 gives 1.
 */
export function escapeTime(cx: number, cy: number, limit: number): number {
  requireInteger(limit, "limit", 1, 1_000_000);
  if (!Number.isFinite(cx) || !Number.isFinite(cy)) return 1;
  let x = 0;
  let y = 0;
  for (let n = 1; n <= limit; n++) {
    [x, y] = [x * x - y * y + cx, 2 * x * y + cy];
    if (x * x + y * y > 4) return n;
  }
  return limit;
}

/** One generation of Conway's Life on a torus. The input is not modified. */
export function lifeStep(width: number, height: number, cells: Uint8Array): Uint8Array {
  if (cells.length !== width * height) throw new RangeError("cells do not match the size");
  return Uint8Array.from(cells, (alive, i) => {
    const x = i % width;
    const y = Math.floor(i / width);
    let count = 0;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        count += at(cells, ((y + dy + height) % height) * width + ((x + dx + width) % width));
      }
    }
    return count === 3 || (alive === 1 && count === 2) ? 1 : 0;
  });
}

/** Rows of an elementary cellular automaton, first row included. Cells outside are 0. */
export function elementaryAutomaton(rule: number, first: number[], steps: number): number[][] {
  requireInteger(rule, "rule", 0, 255);
  requireInteger(steps, "steps", 0, 100_000);
  const rows = [first];
  for (let s = 0; s < steps; s++) {
    const row = at(rows, s);
    rows.push(row.map((c, i) => (rule >> ((row[i - 1] ?? 0) * 4 + c * 2 + (row[i + 1] ?? 0))) & 1));
  }
  return rows;
}

/**
 * Parallel rewriting: every symbol is replaced at once, and symbols without a rule stay.
 * The length is computed before each step, so an explosive grammar stops before it is built.
 */
export function rewrite(
  axiom: string,
  rules: Record<string, string>,
  steps: number,
  maxLength = 1_000_000,
): string {
  requireInteger(steps, "steps", 0, 10_000);
  const replace = (symbol: string) =>
    Object.hasOwn(rules, symbol) ? at([rules[symbol] ?? ""], 0) : symbol;
  // Symbols are UTF-16 code units, so every string has one unambiguous split.
  let text = axiom;
  for (let s = 0; s < steps; s++) {
    const symbols = text.split("");
    const length = symbols.reduce((sum, c) => sum + replace(c).length, 0);
    if (length > maxLength) throw new RangeError(`step ${s + 1} exceeds ${maxLength} symbols`);
    text = symbols.map(replace).join("");
  }
  return text;
}

/** x' = a·x + b·y + e, y' = c·x + d·y + f */
export type AffineMap = readonly [a: number, b: number, c: number, d: number, e: number, f: number];

/**
 * Chaos game for an iterated function system, starting at the first map's fixed point.
 * That point lies on the attractor, so no burn-in is needed.
 */
export function chaosGame(
  maps: AffineMap[],
  weights: number[],
  random: Random,
  count: number,
): Vec2[] {
  requireInteger(count, "count", 0, 10_000_000);
  if (maps.length === 0 || maps.length !== weights.length)
    throw new RangeError("one weight per map");
  for (const w of weights) requireNumber(w, "weight", 0);
  const total = weights.reduce((a, b) => a + b, 0);
  requireNumber(total, "total weight", Number.MIN_VALUE);
  const [a, b, c, d, e, f] = at(maps, 0);
  const det = (1 - a) * (1 - d) - b * c;
  if (det === 0) throw new RangeError("the first map has no unique fixed point");
  let x = ((1 - d) * e + b * f) / det;
  let y = (c * e + (1 - a) * f) / det;
  const last = weights.findLastIndex((w) => w > 0);
  return Array.from({ length: count }, () => {
    let pick = random() * total;
    let k = 0;
    while (k < last && pick >= at(weights, k)) pick -= at(weights, k++);
    const [ma, mb, mc, md, me, mf] = at(maps, k);
    [x, y] = [ma * x + mb * y + me, mc * x + md * y + mf];
    return [x, y];
  });
}

export type Derivative = (t: number, y: readonly number[]) => number[];

/** Classical fourth-order Runge–Kutta with a fixed step. Returns every state, start included. */
export function rungeKutta4(f: Derivative, start: number[], dt: number, steps: number): number[][] {
  requireInteger(steps, "steps", 0, 10_000_000);
  if (!Number.isFinite(dt)) throw new RangeError("dt must be finite");
  const add = (y: number[], k: number[], h: number) => y.map((v, i) => v + h * at(k, i));
  const states = [start];
  for (let s = 0; s < steps; s++) {
    const y = at(states, s);
    const t = s * dt;
    const k1 = f(t, y);
    const k2 = f(t + dt / 2, add(y, k1, dt / 2));
    const k3 = f(t + dt / 2, add(y, k2, dt / 2));
    const k4 = f(t + dt, add(y, k3, dt));
    states.push(
      y.map((v, i) => v + (dt / 6) * (at(k1, i) + 2 * at(k2, i) + 2 * at(k3, i) + at(k4, i))),
    );
  }
  return states;
}

/** Lyapunov exponent of x → r·x·(1−x), in nats per step. -Infinity on a superstable orbit. */
export function logisticLyapunov(r: number, x0: number, steps: number, burnIn: number): number {
  requireNumber(r, "r", 0, 4);
  requireNumber(x0, "x0", 0, 1);
  requireInteger(steps, "steps", 1, 100_000_000);
  requireInteger(burnIn, "burnIn", 0, 100_000_000);
  let x = x0;
  let sum = 0;
  for (let i = 0; i < burnIn + steps; i++) {
    if (i >= burnIn) sum += Math.log(Math.abs(r * (1 - 2 * x)));
    x = r * x * (1 - x);
  }
  return sum / steps;
}

/** `pulses` ones spread as evenly as possible over `steps`, starting with a one. */
export function euclideanRhythm(pulses: number, steps: number): number[] {
  requireInteger(steps, "steps", 1, 1_000_000);
  requireInteger(pulses, "pulses", 0, steps);
  return Array.from({ length: steps }, (_, i) => ((i * pulses) % steps < pulses ? 1 : 0));
}
