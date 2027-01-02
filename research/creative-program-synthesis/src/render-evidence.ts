import { rasterDigest } from "../../../packages/artwork-manifest/src/digests.ts";
import { structuredDigest } from "../../../packages/contracts/src/index.ts";
import { type Compiled } from "../../../packages/creative-compiler/src/compiler.ts";
import { programDigest, type VisualProgram } from "../../../packages/visual-program/src/program.ts";
import { rasterReference } from "../../../packages/visual-program/src/reference.ts";
import { captureTimes, pixelMetrics } from "./observations.ts";

interface FrameCapture {
  readonly frame: number;
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
}

export interface CaptureEvidence {
  readonly project: string;
  readonly runtime: string;
  readonly frames: readonly FrameCapture[];
}

export interface RenderTolerance {
  readonly channel: number;
  readonly fraction: number;
}

/** Compare captured pixels only after a host verifier binds the exact artifact and frame digests. */
export function compareCapturedRender(
  program: VisualProgram,
  project: Compiled,
  packet: CaptureEvidence,
  tolerance: RenderTolerance,
  verify: (receipt: {
    readonly project: string;
    readonly runtime: string;
    readonly graph: string;
    readonly tolerance: RenderTolerance;
    readonly fixedFocus: boolean;
    readonly frames: readonly { readonly index: number; readonly digest: string }[];
  }) => boolean,
  options: { readonly fixedFocus: boolean },
) {
  const block = (reason: string) => ({ status: "blocked" as const, reason });
  if (
    programDigest(program) !== project.graph ||
    packet.project !== project.digest ||
    typeof packet.runtime !== "string" ||
    !/^sha256:[0-9a-f]{64}$/u.test(packet.runtime) ||
    project.dependency !== "complete" ||
    structuredDigest("creative-compiler/v1/project", {
      graph: project.graph,
      target: project.target,
      files: project.files,
    }) !== project.digest
  )
    return block("capture_scope_differs");
  if (
    !Number.isSafeInteger(tolerance.channel) ||
    tolerance.channel < 0 ||
    tolerance.channel > 48 ||
    !Number.isFinite(tolerance.fraction) ||
    tolerance.fraction < 0 ||
    tolerance.fraction > 0.1
  )
    return block("invalid_render_tolerance");

  if (project.target === "svg" && project.captureFrame === null)
    return block("capture_frame_sequence");
  const times = project.captureFrame === null ? captureTimes(program) : [project.captureFrame];
  if (
    packet.frames.length !== times.length ||
    times.some((time) => !Number.isSafeInteger(time) || time < 0 || time >= program.frames)
  ) {
    return block("capture_frame_sequence");
  }
  const snapshots = packet.frames.map((frame, i) => {
    if (
      frame.frame !== times[i] ||
      frame.width !== program.width ||
      frame.height !== program.height ||
      !(frame.rgba instanceof Uint8Array) ||
      frame.rgba.length !== program.width * program.height * 4
    )
      return null;
    const rgba = new Uint8Array(frame.rgba);
    return { ...frame, rgba, digest: rasterDigest(frame.width, frame.height, rgba) };
  });
  if (snapshots.some((frame) => frame === null)) return block("capture_frame_shape");
  const frames = snapshots.filter((frame) => frame !== null);
  const expected = structuredClone(program);
  const { channel, fraction } = tolerance;
  const fixedFocus = options.fixedFocus;
  const scope = {
    graph: project.graph,
    project: packet.project,
    runtime: packet.runtime,
    tolerance: { channel, fraction },
    fixedFocus,
    frames: frames.map(({ frame, digest }) => ({ index: frame, digest })),
  };
  if ((verify(structuredClone(scope)) as unknown) !== true)
    return block("capture_receipt_unverified");
  const problems = new Set<string>();
  const examined = frames.map(({ frame, rgba, digest }) => {
    const target = rasterReference(expected, frame);
    const actual = pixelMetrics(expected, rgba, channel);
    const reference = pixelMetrics(expected, target.rgba, channel);
    let differing = 0;
    let inkMismatch = 0;
    let inkInterior = 0;
    const background =
      expected.background
        .slice(1)
        .match(/../gu)
        ?.map((part) => parseInt(part, 16)) ?? [];
    const joinsBackground = (offset: number) =>
      background.every((c, i) => Math.abs(c - (target.rgba[offset + i] ?? c)) <= channel);
    const delta = (offset: number) =>
      [0, 1, 2, 3].some(
        (c) => Math.abs((rgba[offset + c] ?? 0) - (target.rgba[offset + c] ?? 0)) > channel,
      );
    for (let i = 0; i < rgba.length; i += 4) {
      const changed = delta(i);
      if (changed) differing++;
      const x = (i / 4) % expected.width;
      const y = Math.floor(i / (4 * expected.width));
      if (
        x > 0 &&
        x < expected.width - 1 &&
        y > 0 &&
        y < expected.height - 1 &&
        [i, i - 4, i + 4, i - 4 * expected.width, i + 4 * expected.width].every(
          (offset) => !joinsBackground(offset),
        )
      ) {
        inkInterior++;
        if (changed && background.some((c, part) => Math.abs(c - (rgba[i + part] ?? c)) > channel))
          inkMismatch++;
      }
    }
    const ratio = differing / (expected.width * expected.height);
    if (actual.visible === 0) problems.add("empty_frame");
    if (actual.outerVisible < reference.outerVisible * 0.8) problems.add("missing_shapes");
    if (fixedFocus && !actual.focusVisible) problems.add("focus_not_visible");
    if (ratio > fraction) problems.add("pixels_outside_tolerance");
    if (inkInterior > 0 && inkMismatch / inkInterior > fraction)
      problems.add("colour_or_compositing_drift");
    const referenceDigest = rasterDigest(expected.width, expected.height, target.rgba);
    return {
      frame,
      digest,
      referenceDigest,
      differing,
      visible: actual.visible,
      focusVisible: actual.focusVisible,
    };
  });
  if (
    new Set(examined.map(({ referenceDigest }) => referenceDigest)).size > 1 &&
    new Set(frames.map(({ digest }) => digest)).size === 1
  )
    problems.add("frozen_motion");
  return {
    status: "compared" as const,
    receipt: structuredDigest("creative-render-comparison/v1", scope),
    problems: [...problems],
    frames: examined,
  };
}
