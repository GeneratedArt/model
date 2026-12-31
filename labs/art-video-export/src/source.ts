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
  readonly editable: {
    readonly layout: Composition;
    readonly storyboard: ReturnType<typeof compileStoryboard>["story"];
  };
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
  const source: VideoSource = {
    digest: structuredDigest("art-video/v1/source", { layout: digest, timeline: timeline.digest }),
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
    editable: structuredClone({ layout, storyboard: timeline.story }),
    makeFrame(frame) {
      const scene = sampleStory(timeline, frame);
      const view = {
        camera: scene.camera,
        poses: new Map(
          [...scene.subjects].map(([id, pose]) => [
            id,
            { ...pose, opacity: pose.opacity * pose.light },
          ]),
        ),
      };
      const { rgba } = rasterComposition(layout, view);
      const rgb = new Uint8Array(layout.width * layout.height * 3);
      for (let i = 0; i < rgb.length / 3; i++) rgb.set(rgba.subarray(i * 4, i * 4 + 3), i * 3);
      return rgb;
    },
  };
  checkSource(source);
  return source;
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
