/** A value the platform did not give us. It is never replaced by zero. */
export interface Unavailable {
  status: "unavailable";
  reason: string;
}

export interface FrameTimes {
  status: "measured";
  /** Wall time around a draw and a one-pixel readback. It is not GPU time. */
  clock: "wall";
  frames: number;
  p50Ms: number;
  p95Ms: number;
}

/** Nearest-rank percentile: always a value that was really measured. */
export function percentile(samples: readonly number[], share: number): number {
  if (samples.length === 0) throw new RangeError("no samples");
  if (!(share > 0 && share <= 1)) throw new RangeError("share must be above 0 and at most 1");
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.ceil(share * sorted.length) - 1] ?? NaN;
}

/** Twenty frames are needed before a 95th percentile is anything but the maximum. */
export const MIN_FRAMES = 20;

export function summarize(samples: readonly number[]): FrameTimes | Unavailable {
  if (samples.length < MIN_FRAMES) return { status: "unavailable", reason: "too_few_frames" };
  if (samples.every((v) => v === 0)) {
    return { status: "unavailable", reason: "below_clock_resolution" };
  }
  return {
    status: "measured",
    clock: "wall",
    frames: samples.length,
    p50Ms: percentile(samples, 0.5),
    p95Ms: percentile(samples, 0.95),
  };
}

export interface GpuTime {
  status: "measured";
  clock: "gpu";
  nanoseconds: number;
}

export function gpuTime(nanoseconds: number | null): GpuTime | Unavailable {
  if (nanoseconds === null) return { status: "unavailable", reason: "timer_missing" };
  // Browsers round these timers, so zero means "too short to see" and not "free".
  if (nanoseconds <= 0) return { status: "unavailable", reason: "below_clock_resolution" };
  return { status: "measured", clock: "gpu", nanoseconds };
}
