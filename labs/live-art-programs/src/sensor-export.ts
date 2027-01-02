/** Export bounded, pre-authorized fixture controls into an offline rehearsal. */
import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, statSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { installedHosts, profilePlan } from "./qualification.ts";
import {
  makeSensorSound,
  parseSensorTimeline,
  raster,
  sensorProof,
  sensorRects,
  SENSOR_SIZE,
} from "./sensor-score.ts";

const [input, directory, ...extra] = process.argv.slice(2);
if (!input || !directory || extra.length || statSync(input).size > 320_000)
  throw new Error("expected_bounded_sensor_export");
const plan = parseSensorTimeline(JSON.parse(readFileSync(input, "utf8")) as unknown);
const sound = makeSensorSound(plan);
const write = (name: string, value: Uint8Array | string) => {
  writeFileSync(join(directory, name), value, { flag: "wx" });
};
const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
write("sound.graph", sound.graph);
const preview = plan.timeline[Math.floor(plan.frames / 2)];
if (!preview) throw new Error("missing_sensor_preview");
const previewProof = sensorProof(sensorRects(plan, preview));
write("preview.png", previewProof.png);
write("preview.svg", previewProof.svg);
const buffer = openSync(join(directory, "visual.rgb"), "wx");
const frameHashes = new Set<string>();
try {
  for (const frame of plan.timeline) {
    const bytes = raster(sensorRects(plan, frame));
    if (writeSync(buffer, bytes) !== bytes.length) throw new Error("short_sensor_frame_write");
    frameHashes.add(createHash("sha256").update(bytes).digest("hex"));
  }
} finally {
  closeSync(buffer);
}
const hosts = installedHosts();
const profiles = Object.fromEntries(
  (
    [
      ["hydra", "visual.hydra.js"],
      ["supercollider", "score.scd"],
      ["faust", "voice.dsp"],
      ["web-audio", "offline-audio.json"],
    ] as const
  ).map(([name, path]) => {
    const { source, ...profile } = profilePlan(name, sound.clock, hosts);
    write(path, source);
    return [name, { path, ...profile, lane: "layer-zero-demo" }];
  }),
);
write(
  "score.json",
  json({
    version: 1,
    evidenceClass: "synthetic",
    size: SENSOR_SIZE,
    sampleRate: sound.clock.sampleRate,
    fps: sound.clock.fps,
    videoFrames: plan.timeline.length,
    audioSamples: sound.clock.frames,
    previewSample: preview.sample,
    distinctFrames: frameHashes.size,
    audioCues: sound.cueSheet,
    gapStarts: sound.gapStarts,
    profiles,
    mute: plan.mute,
  }),
);
