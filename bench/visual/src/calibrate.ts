import { wilson95 } from "@generatedart/evaluation-protocol";
import { type Comparison, compareImages, type Tolerances } from "./compare.ts";
import { type DecodedPng, decodePng, encodePng, type Raster } from "./png.ts";
import { DEFECTS, rasterNoise, syntheticImage } from "./synthetic.ts";

/** Starting limits for one platform compared with itself. Proposed, and not yet approved. */
export const SAME_PLATFORM: Tolerances = {
  channel: 2,
  maxChangedRatio: 0.0005,
  maxRegionPixels: 8,
  minMeanSsim: 0.995,
  minWindowSsim: 0.95,
  maxDeltaE95: 1,
  maxDeltaE: 3,
};

/** An image alarm: any dimension that is not a pass. */
export const alarms = (c: Comparison): boolean =>
  [c.geometry.status, c.pixels?.status, c.perceptual?.status, c.color.status].some(
    (s) => s !== "pass",
  );

export interface Calibration {
  goodPairs: number;
  falseAlarms: number;
  falseAlarmInterval: { low: number; high: number };
  defects: Record<string, { trials: number; detected: number }>;
}

const decoded = (image: Raster): DecodedPng => decodePng(encodePng(image));

/** Measures both error directions. One without the other says nothing about a limit. */
export function calibrate(limits: Tolerances, seeds: number[]): Calibration {
  const defects: Calibration["defects"] = {};
  let falseAlarms = 0;
  for (const seed of seeds) {
    const image = syntheticImage(seed);
    const reference = decoded(image);
    if (alarms(compareImages(reference, decoded(rasterNoise(image, seed)), limits))) falseAlarms++;
    for (const [name, apply] of Object.entries(DEFECTS)) {
      const entry = (defects[name] ??= { trials: 0, detected: 0 });
      entry.trials += 1;
      if (alarms(compareImages(reference, decoded(apply(image)), limits))) entry.detected += 1;
    }
  }
  return {
    goodPairs: seeds.length,
    falseAlarms,
    falseAlarmInterval: wilson95(falseAlarms, seeds.length),
    defects,
  };
}
