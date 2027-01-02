import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sha256, structuredDigest } from "../../../packages/contracts/src/index.ts";
import {
  compileStoryboard,
  type Action,
  type Storyboard,
} from "../../../packages/art-storyboard/src/timeline.ts";
import { contactSheet } from "../../../packages/art-storyboard/src/contact.ts";
import {
  compositionConditioning,
  exportRaster,
  inspectComposition,
  vectorComposition,
  type Composition,
  type Layer,
} from "../../concept-images/src/composition.ts";
import { exportVideo } from "./export.ts";
import { asVideoSource } from "./source.ts";
import { admitTools, fileDigest } from "./tools.ts";

const brief =
  "A jade disk crosses an empty slate field. Keep the amber landmark fixed in the world. Hold at the opening, pan right, cut and repeat at a different speed. Use no red.";
const approvedBrief = structuredDigest("art-video/research-brief/v1", brief);
const makeLayer = (
  id: string,
  bounds: Layer["bounds"],
  z: number,
  kind: "rect" | "ellipse",
  locked: boolean,
): Layer => ({
  id,
  subject: id,
  bounds,
  ink: id,
  z,
  opacity: 1,
  locked,
  mask: null,
  edge: "crisp",
  depth: 0,
  shape: { kind },
});
const layout: Composition = {
  version: 1,
  approvedBrief,
  width: 96,
  height: 64,
  seed: 27,
  palette: { ground: "#141e2c", disk: "#61be95", landmark: "#dab26c" },
  excluded: ["#ff0000"],
  background: "ground",
  layers: [
    makeLayer("disk", [16 / 96, 28 / 64, 16 / 96, 10 / 64], 0, "ellipse", false),
    makeLayer("landmark", [70 / 96, 12 / 64, 8 / 96, 8 / 64], 1, "rect", true),
  ],
  relations: [],
  counts: { disk: 1, landmark: 1 },
  clear: [[0, 0.875, 1, 0.125]],
};
const move = (
  id: string,
  target: string,
  frame: number,
  length: number,
  pixels: number,
): Action => ({
  id,
  target,
  channel: "x",
  start: { kind: "at", frame },
  length,
  from: 0,
  to: pixels / 96,
  easing: "linear",
  origin: "artist-approved",
});
const story: Storyboard = {
  version: 1,
  approvedBrief,
  rate: { numerator: 24, denominator: 1 },
  frames: 48,
  loop: false,
  subjects: layout.layers.map(({ id, bounds }) => ({ id, box: bounds, keepInFrame: true })),
  shots: [
    {
      id: "sweep",
      start: 0,
      end: 24,
      transition: "continuous",
      lens: "orthographic",
      caption: "Hold, then pan right",
      origin: "artist-approved",
    },
    {
      id: "return",
      start: 24,
      end: 48,
      transition: "cut",
      lens: "orthographic",
      caption: "Cut to a shorter move",
      origin: "artist-approved",
    },
  ],
  cues: [{ id: "second-shot", frame: 24, origin: "artist-approved" }],
  actions: [
    move("disk-out", "disk", 4, 19, 34),
    move("pan-out", "camera", 4, 19, 10),
    move("disk-after-cut", "disk", 24, 23, 23),
    move("pan-after-cut", "camera", 24, 23, 7),
  ],
};

const [root, extra] = process.argv.slice(2);
if (!root || extra !== undefined)
  throw new Error(
    "usage: node labs/art-video-export/src/research-demo.ts <existing-local-directory>",
  );
const timeline = compileStoryboard(story);
const source = asVideoSource(layout, timeline);
const encoder = "/usr/bin/ffmpeg";
const probe = "/usr/bin/ffprobe";
const pins = {
  profile: "original-local-research",
  encoder: { path: encoder, digest: await fileDigest(encoder) },
  probe: { path: probe, digest: await fileDigest(probe) },
};
const approve = (candidate: typeof pins) =>
  candidate.profile === pins.profile &&
  candidate.encoder.path === pins.encoder.path &&
  candidate.encoder.digest === pins.encoder.digest &&
  candidate.probe.path === pins.probe.path &&
  candidate.probe.digest === pins.probe.digest;
const started = performance.now();
const output = await exportVideo(source, {
  root,
  name: "signal-crossing",
  pins,
  approved: approve,
  rights: { source: approvedBrief, localDerivative: true },
  wallMs: 30000,
  audio: null,
});
const folder = join(root, "signal-crossing");
const signal = AbortSignal.timeout(30000);
const tool = await admitTools(pins, approve, folder, signal);
const bytesPerFrame = layout.width * layout.height * 3;
const size = bytesPerFrame * story.frames;
const pixels = Buffer.alloc(size);
let offset = 0;
await tool.encode(
  [
    "-v",
    "error",
    "-nostdin",
    "-xerror",
    "-i",
    "video.mkv",
    "-map",
    "0:v:0",
    "-threads",
    "1",
    "-fps_mode",
    "passthrough",
    "-f",
    "rawvideo",
    "-pix_fmt",
    "rgb24",
    "pipe:1",
  ],
  {
    cwd: folder,
    signal,
    cap: size,
    consume(chunk) {
      offset += chunk.copy(pixels, offset);
    },
  },
);
const digests = Array.from({ length: story.frames }, (_, i) =>
  sha256(pixels.subarray(i * bytesPerFrame, (i + 1) * bytesPerFrame)),
);
if (
  offset !== size ||
  output.provenance.frames !== structuredDigest("art-video/v1/rgb-frame-digests", digests)
)
  throw new Error("research_capture_mismatch");
const rights = sha256("original generated signal crossing, local research only");
const masked = compositionConditioning(
  layout,
  { method: "direct-image", guide: "mask", layer: "disk", rights },
  (selection, approvedLayout, briefId) =>
    selection.rights === rights &&
    approvedLayout === inspectComposition(layout).digest &&
    briefId === approvedBrief,
);
if (
  masked.source === null ||
  masked.guide === null ||
  masked.source.descriptor.artifact !== digests[0]
)
  throw new Error("research_conditioning_mismatch");
const evidence = {
  version: 1,
  artwork: "synthetic",
  method: "editable-procedural",
  brief,
  approvedBrief,
  source: source.digest,
  width: layout.width,
  height: layout.height,
  fps: [story.rate.numerator, story.rate.denominator],
  seed: layout.seed,
  raw: sha256(pixels),
  project: output.provenance.project,
  decoder: pins.encoder.digest,
  movie: output.output,
  decoderReceipt: output.digest,
  motion: output.temporal.requestedMotion,
  edit: { source: masked.source.descriptor, mask: masked.guide.descriptor },
  elapsedMs: performance.now() - started,
  maxSupervisorRssKiB: process.resourceUsage().maxRSS,
};
const save = (name: string, data: Uint8Array | string) =>
  writeFile(join(folder, name), data, { flag: "wx" });
await Promise.all([
  save("layout.svg", vectorComposition(layout).svg),
  save("layout.png", exportRaster(layout).png),
  save("storyboard.svg", contactSheet(timeline, [0, 4, 11, 23, 24, 34, 47]).svg),
  save("capture.rgb", pixels),
  save("edit-mask.gray", masked.guide.bytes),
  save("capture.json", JSON.stringify(evidence, null, 2) + "\n"),
]);
