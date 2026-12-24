export interface PerformanceSample {
  /** Time to the first drawn frame. */
  startupMs: number | null;
  /** Time between consecutive presented frames. */
  frameMs: number[];
  cpuMs: number | null;
  /** null when the platform does not expose it. */
  gpuMemoryBytes: number | null;
  graphics: "hardware" | "software" | "unknown";
}

export interface PerformanceBudget {
  graphics: "hardware" | "software";
  maxStartupMs: number;
  maxP95FrameMs: number;
}

export interface PerformanceResult {
  status: "pass" | "fail" | "not_measured" | "not_comparable";
  reasons: string[];
  startupMs: number | null;
  frames: number;
  p50FrameMs: number | null;
  p95FrameMs: number | null;
  framesPerSecond: number | null;
  cpuMs: number | null;
  gpuMemoryBytes: number | null;
}

const MIN_FRAMES = 30;

/** Nearest-rank percentile. */
export function percentile(values: number[], p: number): number | null {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)] ?? null;
}

/** A software renderer says nothing about a hardware budget, so the two are never compared. */
export function assessPerformance(
  sample: PerformanceSample | null,
  budget: PerformanceBudget | null,
): PerformanceResult {
  if (
    budget !== null &&
    ![budget.maxStartupMs, budget.maxP95FrameMs].every((v) => Number.isFinite(v) && v > 0)
  ) {
    throw new RangeError("a budget must be a positive number");
  }
  const isTime = (v: number | null) => v === null || (Number.isFinite(v) && v >= 0);
  // Two frames cannot be presented at the same instant, so a zero means a broken clock.
  if (
    sample !== null &&
    (!sample.frameMs.every((f) => Number.isFinite(f) && f > 0) ||
      ![sample.startupMs, sample.cpuMs, sample.gpuMemoryBytes].every(isTime))
  ) {
    const nothing = assessPerformance(null, null);
    return { ...nothing, reasons: ["sample_not_valid"] };
  }
  const frames = sample?.frameMs ?? [];
  const total = frames.reduce((sum, f) => sum + f, 0);
  const result: PerformanceResult = {
    status: "pass",
    reasons: [],
    startupMs: sample?.startupMs ?? null,
    frames: frames.length,
    p50FrameMs: percentile(frames, 0.5),
    p95FrameMs: percentile(frames, 0.95),
    framesPerSecond: total > 0 ? (1000 * frames.length) / total : null,
    cpuMs: sample?.cpuMs ?? null,
    gpuMemoryBytes: sample?.gpuMemoryBytes ?? null,
  };
  const end = (status: PerformanceResult["status"], ...reasons: string[]) => ({
    ...result,
    status,
    reasons,
  });
  if (sample === null) return end("not_measured", "no_sample");
  if (budget === null) return end("not_measured", "no_declared_budget");
  if (sample.graphics !== budget.graphics) return end("not_comparable", "graphics_differ");
  if (result.startupMs === null || result.p95FrameMs === null || frames.length < MIN_FRAMES) {
    return end("not_measured", "too_few_samples");
  }
  const reasons: string[] = [];
  if (result.startupMs > budget.maxStartupMs) reasons.push("startup_over_budget");
  if (result.p95FrameMs > budget.maxP95FrameMs) reasons.push("frames_over_budget");
  return reasons.length > 0 ? end("fail", ...reasons) : result;
}
