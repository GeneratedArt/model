import { sha256 } from "../../../packages/contracts/src/index.ts";
import { mulberry32 } from "../../p5/src/streams.ts";
import type { MotionReplay } from "./replay.ts";

interface FieldOptions {
  readonly width: number;
  readonly height: number;
  readonly particles: number;
  readonly seed: number;
}
const integer = (value: number, min: number, max: number) =>
  Number.isSafeInteger(value) && value >= min && value <= max;

/** A disposable integer feedback study. Replaying a seek allocates fresh, bounded buffers. */
export function motionFieldAt(
  replay: MotionReplay,
  tick: number,
  options: FieldOptions,
  signal?: AbortSignal,
) {
  const { width, height, particles, seed } = options;
  if (
    !integer(tick, 0, replay.samples.length - 1) ||
    !integer(width, 8, 64) ||
    !integer(height, 8, 64) ||
    !integer(particles, 1, 64) ||
    !integer(seed, 0, 0xffffffff) ||
    width * height * (tick + 1) > 4_000_000
  )
    throw new Error("motion_field_budget");
  const xStream = mulberry32((seed ^ 0x4ab184e7) >>> 0);
  const yStream = mulberry32((seed ^ 0x9e3779b9) >>> 0);
  const points = Array.from({ length: particles }, (_, index) => ({
    x: Math.floor(xStream() * width),
    y: Math.floor(yStream() * height),
    direction: index % 2 === 0 ? 1 : -1,
  }));
  let prior = new Uint8Array(width * height),
    next = new Uint8Array(width * height);
  let generation = 0;
  let ready = false;
  for (let at = 0; at <= tick; at++) {
    signal?.throwIfAborted();
    const state = replay.samples[at];
    if (!state) throw new Error("missing_motion_field_state");
    ready = state.available;
    if (!ready || state.generation !== generation) {
      prior.fill(0);
      next.fill(0);
      generation = state.generation;
      if (!ready) continue;
    }
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        const left = y * width + Math.max(0, x - 1),
          right = y * width + Math.min(width - 1, x + 1);
        const up = Math.max(0, y - 1) * width + x,
          down = Math.min(height - 1, y + 1) * width + x;
        next[i] =
          ((prior[i] ?? 0) * 8 +
            (prior[left] ?? 0) +
            (prior[right] ?? 0) +
            (prior[up] ?? 0) +
            (prior[down] ?? 0)) >>
          4;
      }
    }
    const p = Math.min(width - 1, (state.x * width) >> 16);
    next[Math.floor(height / 2) * width + p] = Math.min(
      255,
      32 + state.contacts * 16 + (state.energy >> 8),
    );
    for (const point of points) {
      if (at % 2 === 0) point.x = (point.x + point.direction + width) % width;
      if (at % 3 === 0) point.y = (point.y + Math.sign(state.velocity) + height) % height;
      const i = point.y * width + point.x;
      next[i] = Math.min(255, (next[i] ?? 0) + 48);
    }
    [prior, next] = [next, prior];
  }
  return {
    tick,
    width,
    height,
    particles,
    generation,
    ready,
    values: prior,
    digest: sha256(prior),
    memoryBytes: width * height * 2,
    trace: replay.digest,
    evidenceClass: "synthetic" as const,
  };
}
