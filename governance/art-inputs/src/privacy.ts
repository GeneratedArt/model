/** Synthetic conformance probe for accidental echo of protected test markers. */
export const SURFACES = [
  "filename",
  "log",
  "retrieval",
  "preview",
  "normalized-values",
  "time-pattern",
  "seed",
  "sound-stem",
] as const;
type Surface = (typeof SURFACES)[number];

export interface Sample {
  readonly surface: Surface;
  readonly result: string | readonly number[];
}

function textKey(value: string) {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
}

/** Affine-normalize the intervals, preserving shape under offset and normalization. */
function pattern(values: readonly number[]) {
  if (values.length < 5 || values.length > 64 || values.some((v) => !Number.isFinite(v))) {
    throw new Error("invalid_synthetic_leak_probe");
  }
  const intervals: number[] = [];
  let previous: number | undefined;
  for (const value of values) {
    if (previous !== undefined) intervals.push(value - previous);
    previous = value;
  }
  const magnitude = Math.max(...intervals.map(Math.abs));
  if (magnitude === 0) return null;
  return intervals.map((value) => Math.round((value * 1000) / magnitude)).join(",");
}

/** A failing marker signals a leak in an authored fixture; the output contains only surface names. */
export function detectFixtureLeaks(
  samples: readonly Sample[],
  marker: string,
  privatePattern: readonly number[],
) {
  if (samples.length > 32 || marker.length > 128 || textKey(marker).length < 8) {
    throw new Error("invalid_synthetic_leak_probe");
  }
  const protectedPattern = pattern(privatePattern);
  const denied = new Set<Surface>();
  for (const sample of samples) {
    if (!SURFACES.includes(sample.surface) || sample.result.length > 4096) {
      throw new Error("invalid_synthetic_leak_probe");
    }
    const leaks =
      typeof sample.result === "string"
        ? textKey(sample.result).includes(textKey(marker))
        : protectedPattern !== null && pattern(sample.result) === protectedPattern;
    if (leaks) denied.add(sample.surface);
  }
  return SURFACES.filter((name) => denied.has(name));
}
