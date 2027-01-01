import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  approveBrief,
  semanticControls,
} from "../../../native/contracts/src/artist-brief/brief.ts";
import { parseBrief } from "../../../native/contracts/src/artist-brief/parser.ts";
import {
  compileStoryboard,
  type Action,
  type Storyboard,
} from "../../../packages/art-storyboard/src/timeline.ts";
import { contactSheet } from "../../../packages/art-storyboard/src/contact.ts";
import { planApprovedImage } from "../../concept-images/src/approved-image.ts";
import { exportRaster, vectorComposition } from "../../concept-images/src/composition.ts";
import { exportVideo } from "./export.ts";
import { asVideoSource } from "./source.ts";
import { fileDigest } from "./tools.ts";

/** This command only renders the original demo with the system fixture tools. */
function orbitTide() {
  const idea =
    "Three blue forms circle an empty centre; use no red; make a six-second loop; 24 fps; aspect 16:9";
  const brief = approveBrief(parseBrief(idea, "en"), 1);
  const controls = semanticControls(brief.brief);
  const { plan } = planApprovedImage(brief, {
    medium: "svg",
    dimensions: [320, 180],
    seed: 210,
    copy: "ORBIT TIDE",
  });
  const actions: Action[] = [];
  const append = (
    id: string,
    target: string,
    channel: Action["channel"],
    frame: number,
    length: number,
    from: number,
    to: number,
    easing: Action["easing"] = "smooth",
  ) =>
    actions.push({
      id,
      target,
      channel,
      length,
      start: { kind: "at", frame },
      from,
      to,
      easing,
      origin: "artist-approved",
    });

  for (const [index, layer] of plan.layers.filter(({ subject }) => subject === "form").entries()) {
    const initial = (index / 3) * Math.PI * 2 - Math.PI / 2;
    const orbit = (step: number) => {
      if (step === 0 || step === 8) return [0, 0] as const;
      const phase = initial + (step / 8) * Math.PI * 2;
      return [
        (Math.cos(phase) - Math.cos(initial)) * 0.31,
        (Math.sin(phase) - Math.sin(initial)) * 0.235,
      ] as const;
    };
    for (let i = 0; i < 8; i++) {
      const [x, y] = orbit(i),
        [nextX, nextY] = orbit(i + 1);
      append(`${layer.id}-x-${i}`, layer.id, "x", 18 * i, 18, x, nextX);
      append(`${layer.id}-y-${i}`, layer.id, "y", 18 * i, 18, y, nextY);
    }
    append(`${layer.id}-in`, layer.id, "opacity", 0, 8, 0.75, 0.875, "linear");
    append(`${layer.id}-across`, layer.id, "opacity", 8, 128, 0.875, 0.625);
    append(`${layer.id}-out`, layer.id, "opacity", 136, 8, 0.625, 0.75, "linear");
  }
  append("camera-out", "camera", "x", 0, 72, 0, 0.028);
  append("camera-home", "camera", "x", 72, 72, 0.028, 0);
  if (controls.frameRate !== 24 || controls.durationMs !== 6000 || controls.loop !== true)
    throw new Error("demo_timing_not_approved");
  const story: Storyboard = {
    version: 1,
    approvedBrief: brief.approvedDigest,
    rate: { numerator: 24, denominator: 1 },
    frames: 144,
    loop: true,
    subjects: plan.layers.map(({ id, bounds }) => ({ id, box: bounds, keepInFrame: true })),
    shots: [
      {
        id: "orbit",
        start: 0,
        end: 144,
        transition: "continuous",
        lens: "orthographic",
        caption: "Three blue forms orbit an empty centre",
        origin: "artist-approved",
      },
    ],
    actions,
    cues: [{ id: "half-turn", frame: 72, origin: "artist-approved" }],
  };
  return { plan, timeline: compileStoryboard(story) };
}

async function main(root: string) {
  const { plan, timeline } = orbitTide();
  const source = asVideoSource(plan, timeline);
  const encoder = "/usr/bin/ffmpeg",
    probe = "/usr/bin/ffprobe";
  const pins = {
    profile: "original-orbit-tide",
    encoder: { path: encoder, digest: await fileDigest(encoder) },
    probe: { path: probe, digest: await fileDigest(probe) },
  };
  const started = performance.now();
  const receipt = await exportVideo(source, {
    root,
    name: "orbit-tide",
    pins,
    approved: (candidate) =>
      candidate.profile === pins.profile &&
      candidate.encoder.path === encoder &&
      candidate.encoder.digest === pins.encoder.digest &&
      candidate.probe.path === probe &&
      candidate.probe.digest === pins.probe.digest,
    rights: { source: source.approvedBrief, localDerivative: true },
    audio: null,
    wallMs: 90000,
  });
  const dir = join(root, "orbit-tide");
  const preview = vectorComposition(plan);
  const still = exportRaster(plan);
  await Promise.all([
    writeFile(join(dir, "layout.svg"), preview.svg, { flag: "wx" }),
    writeFile(join(dir, "layout.png"), still.png, { flag: "wx" }),
    writeFile(
      join(dir, "storyboard.svg"),
      contactSheet(timeline, [0, 18, 36, 54, 72, 90, 108, 126]).svg,
      { flag: "wx" },
    ),
  ]);
  console.log(
    JSON.stringify(
      {
        receipt,
        artwork: "synthetic",
        assets: { svg: preview.output, png: still.output },
        supervisorPeakRssKiB: process.resourceUsage().maxRSS,
        elapsedMs: performance.now() - started,
      },
      null,
      2,
    ),
  );
}

const [root, extra] = process.argv.slice(2);
if (!root || extra !== undefined)
  throw new Error("usage: node labs/art-video-export/src/demo.ts <existing-local-directory>");
await main(resolve(root));
