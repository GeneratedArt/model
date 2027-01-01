import { sha256, structuredDigest } from "../../../packages/contracts/src/index.ts";
import {
  inspectComposition,
  rasterComposition,
  type Composition,
} from "../../concept-images/src/composition.ts";
import {
  checkRate,
  sampleStory,
  type Rate,
  compileStoryboard,
} from "../../../packages/art-storyboard/src/timeline.ts";
import { encodePng } from "../../../bench/browser/src/png.ts";

import { prepareControls, renderView, type MotionControls } from "./motion-controls.ts";

export const VIDEO_RENDERER = Object.freeze({
  name: "generatedart-cpu-composition",
  version: 2,
  pixelFormat: "opaque-srgb-rgb24",
  motion: "fixed-120hz-linear-projection",
} as const);

export interface EditableVideo {
  readonly layout: Composition;
  readonly storyboard: ReturnType<typeof compileStoryboard>["story"];
  readonly motion?: MotionControls;
}

export interface SavedVideoProject extends EditableVideo {
  readonly version: 1;
  readonly source: string;
  readonly approvedBrief: string;
  readonly renderer: typeof VIDEO_RENDERER;
}

export interface VideoSource {
  readonly digest: string;
  readonly approvedBrief: string;
  readonly width: number;
  readonly height: number;
  readonly rate: Rate;
  readonly count: number;
  readonly loop: boolean;
  readonly captions: readonly {
    readonly start: number;
    readonly end: number;
    readonly text: string;
  }[];
  readonly editable: EditableVideo;
  readonly makeFrame: (frame: number) => Uint8Array;
}
const isDigest = (x: string) => /^sha256:[a-f0-9]{64}$/u.test(x);

export function checkSource(s: VideoSource) {
  checkRate(s.rate);
  if (
    !isDigest(s.digest) ||
    !isDigest(s.approvedBrief) ||
    ![s.width, s.height, s.count].every(Number.isSafeInteger) ||
    s.width < 16 ||
    s.height < 16 ||
    s.width > 2048 ||
    s.height > 2048 ||
    s.count < 2 ||
    s.count > 720 ||
    s.width * s.height * s.count * 3 > 64 * 1024 * 1024 ||
    typeof s.loop !== "boolean" ||
    s.captions.length > 16 ||
    s.captions.some(
      ({ start, end, text }) =>
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        end <= start ||
        end > s.count ||
        text.length > 100 ||
        !text.isWellFormed(),
    )
  )
    throw new Error("invalid_video_source");
}

export function asVideoSource(
  input: Composition,
  compiled: ReturnType<typeof compileStoryboard>,
  motion?: MotionControls,
): VideoSource {
  const layout = structuredClone(input);
  const timeline = compileStoryboard(compiled.story);
  if (timeline.digest !== compiled.digest) throw new Error("stale_timeline");
  const { digest } = inspectComposition(layout);
  if (layout.approvedBrief !== timeline.story.approvedBrief)
    throw new Error("media_revision_mismatch");
  const poses = new Set(timeline.story.subjects.map(({ id }) => id));
  if (
    layout.layers.length !== poses.size ||
    layout.layers.some(({ id, bounds }) => {
      const tracked = timeline.story.subjects.find((subject) => subject.id === id);
      return tracked === undefined || bounds.some((value, axis) => value !== tracked.box[axis]);
    })
  )
    throw new Error("media_subject_mismatch");
  if (
    timeline.story.shots.some(({ lens }) => lens !== "orthographic") ||
    timeline.story.actions.some(({ channel }) => channel === "focus")
  )
    throw new Error("unsupported_camera_optics");
  if (
    timeline.story.loop &&
    layout.layers.some(
      (layer) =>
        !layer.locked && layer.shape.kind === "procedural" && layer.shape.program.frames > 1,
    )
  )
    throw new Error("procedural_loop_needs_review");
  const locked = new Set(layout.layers.filter(({ locked }) => locked).map(({ id }) => id));
  const baseline = { x: 0, y: 0, scale: 1, angle: 0, opacity: 1, light: 1, zoom: 1, focus: 1 };
  if (
    timeline.story.actions.some(
      (action) =>
        locked.has(action.target) &&
        (action.from !== baseline[action.channel] || action.to !== baseline[action.channel]),
    )
  )
    throw new Error("locked_motion_layer");
  const controls =
    motion === undefined ? null : prepareControls(structuredClone(motion), layout, timeline.story);
  const source: VideoSource = {
    digest: structuredDigest("art-video/v2/source", {
      renderer: VIDEO_RENDERER,
      layout: digest,
      timeline: timeline.digest,
      motion: controls?.digest ?? null,
    }),
    approvedBrief: layout.approvedBrief,
    width: layout.width,
    height: layout.height,
    rate: timeline.story.rate,
    count: timeline.story.frames,
    loop: timeline.story.loop,
    captions: timeline.story.shots.map(({ start, end, caption }) => ({
      start,
      end,
      text: caption,
    })),
    editable: structuredClone({
      layout,
      storyboard: timeline.story,
      ...(controls === null ? {} : { motion: controls.project }),
    }),
    makeFrame(frame) {
      const view = renderView(sampleStory(timeline, frame), controls, timeline.story);
      const { rgba } = rasterComposition(layout, { ...view, programTick: frame });
      const rgb = new Uint8Array(layout.width * layout.height * 3);
      for (let i = 0; i < rgb.length / 3; i++) rgb.set(rgba.subarray(i * 4, i * 4 + 3), i * 3);
      return rgb;
    },
  };
  checkSource(source);
  return source;
}

/** Capture request data before asynchronous encoding can observe later artist edits. */
export function snapshotVideoSource(source: VideoSource): VideoSource {
  const { makeFrame, ...project } = source;
  const snapshot = { ...structuredClone(project), makeFrame };
  checkSource(snapshot);
  return snapshot;
}

export function videoProject(s: VideoSource): SavedVideoProject {
  const { layout, storyboard, motion } = s.editable;
  return structuredClone({
    version: 1,
    renderer: VIDEO_RENDERER,
    source: s.digest,
    approvedBrief: s.approvedBrief,
    layout,
    storyboard,
    ...(motion === undefined ? {} : { motion }),
  });
}

/** Reopen a JSON project through the same bounded declarative renderer. */
export function restoreVideoProject(project: SavedVideoProject) {
  if (
    (project.version as unknown) !== 1 ||
    structuredDigest("art-video/v1/renderer", project.renderer) !==
      structuredDigest("art-video/v1/renderer", VIDEO_RENDERER)
  )
    throw new Error("video_renderer_unavailable");
  const source = asVideoSource(
    project.layout,
    compileStoryboard(project.storyboard),
    project.motion,
  );
  if (source.digest !== project.source || source.approvedBrief !== project.approvedBrief)
    throw new Error("video_project_mismatch");
  return source;
}

export function checkFrameProvenance(
  source: VideoSource,
  frames: readonly string[],
  signal?: AbortSignal,
) {
  const project = videoProject(source);
  const reopened = restoreVideoProject(project);
  if (
    reopened.width !== source.width ||
    reopened.height !== source.height ||
    reopened.count !== source.count ||
    reopened.loop !== source.loop ||
    reopened.rate.numerator !== source.rate.numerator ||
    reopened.rate.denominator !== source.rate.denominator ||
    structuredDigest("art-video/v1/captions", source.captions) !==
      structuredDigest("art-video/v1/captions", reopened.captions) ||
    frames.length !== reopened.count
  )
    throw new Error("video_project_mismatch");
  for (const [index, digest] of frames.entries()) {
    signal?.throwIfAborted();
    if (digest !== sha256(rgbFrame(reopened, index)))
      throw new Error("video_frame_provenance_mismatch");
  }
  return project;
}

export function rgbFrame(s: VideoSource, index: number) {
  const rgb = s.makeFrame(index);
  if (!(rgb instanceof Uint8Array) || rgb.length !== s.width * s.height * 3)
    throw new Error("invalid_rgb_frame");
  return Buffer.from(rgb);
}
export function checkResume(
  source: VideoSource,
  resume: { readonly source: string; readonly frameDigests: readonly string[] },
) {
  checkSource(source);
  if (
    resume.source !== source.digest ||
    resume.frameDigests.length > source.count ||
    resume.frameDigests.some(
      (digest, index) => !isDigest(digest) || digest !== sha256(rgbFrame(source, index)),
    )
  )
    throw new Error("stale_video_resume");
}
export function incompleteSequence(
  source: VideoSource,
  resume?: { readonly source: string; readonly frameDigests: readonly string[] },
) {
  checkSource(source);
  if (resume !== undefined) checkResume(source, resume);
  const start = resume?.frameDigests.length ?? 0;
  return {
    status: "incomplete_sequence" as const,
    source: source.digest,
    captions: source.captions,
    start,
    *frames() {
      for (let index = start; index < source.count; index++) {
        const rgb = rgbFrame(source, index),
          rgba = new Uint8Array(source.width * source.height * 4);
        for (let i = 0; i < rgb.length / 3; i++) {
          rgba.set(rgb.subarray(i * 3, i * 3 + 3), i * 4);
          rgba[i * 4 + 3] = 255;
        }
        const png = encodePng({ width: source.width, height: source.height, rgba });
        yield { index, png, digest: sha256(png), rgbDigest: sha256(rgb) };
      }
    },
  };
}
