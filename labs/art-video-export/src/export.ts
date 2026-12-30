import { link, mkdir, mkdtemp, rm, stat, statfs, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sha256, structuredDigest } from "../../../packages/contracts/src/index.ts";
import { presentationTime } from "../../../packages/art-storyboard/src/timeline.ts";
import { checkSource, rgbFrame, type VideoSource } from "./source.ts";
import { admitTools, fileDigest, type MediaToolPins } from "./tools.ts";

const AUDIO_RATE = 48000;
const PTS_TOLERANCE_SECONDS = 0.00051;
const DURATION_TOLERANCE_SECONDS = 0.002;
const DECODE_LIMIT = 96 * 1024 * 1024;
type Tool = Awaited<ReturnType<typeof admitTools>>;

export interface Calibration {
  readonly pcmS16le: Uint8Array;
  readonly original: true;
  readonly sampleRate: 48000;
  readonly source: string;
}

export function calibration(source: VideoSource, cueFrame: number): Calibration {
  checkSource(source);
  if (!Number.isSafeInteger(cueFrame) || cueFrame < 0 || cueFrame >= source.count)
    throw new Error("invalid_audio_cue");
  const samples = Math.round(
    ((source.count * source.rate.denominator) / source.rate.numerator) * AUDIO_RATE,
  );
  if (samples > 25 * AUDIO_RATE) throw new Error("audio_budget");
  const bytes = Buffer.alloc(samples * 2);
  const marker = Math.round(
    ((cueFrame * source.rate.denominator) / source.rate.numerator) * AUDIO_RATE,
  );
  // A 1 ms alternating calibration pulse in an otherwise silent track.
  for (let i = 0; i < 48 && marker + i < samples; i++)
    bytes.writeInt16LE(i % 2 === 0 ? 12000 : -12000, (marker + i) * 2);
  return { pcmS16le: bytes, original: true, sampleRate: AUDIO_RATE, source: source.digest };
}

function opaqueFrames(source: VideoSource, hashes: string[], signal: AbortSignal) {
  return (function* () {
    let visible = false;
    for (let index = 0; index < source.count; index++) {
      signal.throwIfAborted();
      const rgb = rgbFrame(source, index);
      if (!visible) {
        for (let offset = 3; offset < rgb.length; offset += 3) {
          if (rgb[offset] !== rgb[0] || rgb[offset + 1] !== rgb[1] || rgb[offset + 2] !== rgb[2]) {
            visible = true;
            break;
          }
        }
      }
      hashes.push(sha256(rgb));
      yield rgb;
    }
    if (!visible) throw new Error("blank_video");
    if (source.loop && hashes[0] === hashes.at(-1)) throw new Error("duplicate_loop_boundary");
  })();
}

function encodeArgs(source: VideoSource, audio: boolean) {
  const rate = `${source.rate.numerator}/${source.rate.denominator}`;
  return [
    "-v",
    "error",
    "-nostdin",
    "-xerror",
    "-noautorotate",
    "-f",
    "rawvideo",
    "-pixel_format",
    "rgb24",
    "-video_size",
    `${source.width}x${source.height}`,
    "-framerate",
    rate,
    "-i",
    "pipe:0",
    ...(audio
      ? ["-f", "s16le", "-ar", String(AUDIO_RATE), "-ac", "1", "-i", "calibration.pcm"]
      : []),
    "-map",
    "0:v:0",
    ...(audio ? ["-map", "1:a:0", "-c:a", "pcm_s16le"] : []),
    "-map_metadata",
    "-1",
    "-threads",
    "1",
    "-c:v",
    "ffv1",
    "-level",
    "3",
    "-pix_fmt",
    "bgr0",
    "-fps_mode",
    "passthrough",
    "-color_primaries",
    "bt709",
    "-colorspace",
    "rgb",
    "-color_trc",
    "iec61966-2-1",
    "-color_range",
    "pc",
    "-metadata:s:v:0",
    "GART_TRANSFER=iec61966-2-1",
    "-f",
    "matroska",
    "derivative.mkv",
  ];
}
interface ProbeTrack {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  time_base?: string;
  avg_frame_rate?: string;
  color_space?: string;
  color_range?: string;
  color_transfer?: string;
  tags?: { GART_TRANSFER?: string };
  sample_rate?: string;
  channels?: number;
  start_time?: string;
}
interface Metadata {
  streams?: ProbeTrack[];
  frames?: { media_type?: string; best_effort_timestamp?: number }[];
  format?: { duration?: string };
}

export async function inspectVideoFile(
  tool: Tool,
  cwd: string,
  source: VideoSource,
  expected: readonly string[],
  audio: Buffer | null,
  signal: AbortSignal,
) {
  const info = JSON.parse(
    await tool.probe(
      [
        "-v",
        "error",
        "-show_streams",
        "-show_format",
        "-show_frames",
        "-of",
        "json",
        "derivative.mkv",
      ],
      { cwd, signal, cap: 4 * 1024 * 1024 },
    ),
  ) as Metadata;
  const streams = info.streams ?? [],
    video = streams.find((entry) => entry.codec_type === "video"),
    sound = streams.find((entry) => entry.codec_type === "audio");
  if (
    streams.length !== (audio === null ? 1 : 2) ||
    video?.codec_name !== "ffv1" ||
    video.width !== source.width ||
    video.height !== source.height ||
    video.color_space !== "gbr" ||
    (video.color_transfer !== undefined && video.color_transfer !== "iec61966-2-1") ||
    video.tags?.GART_TRANSFER !== "iec61966-2-1" ||
    video.color_range !== "pc"
  )
    throw new Error("unexpected_video_stream");
  const [unit, frequency] = (video.time_base ?? "").split("/").map(Number);
  if (
    unit === undefined ||
    frequency === undefined ||
    !Number.isSafeInteger(unit) ||
    !Number.isSafeInteger(frequency) ||
    unit <= 0 ||
    frequency <= 0
  )
    throw new Error("invalid_container_clock");
  const stamps = (info.frames ?? []).filter(({ media_type }) => media_type === "video");
  if (stamps.length !== source.count) throw new Error("decoded_frame_count_mismatch");
  let previous = -Infinity,
    maxDriftSeconds = 0;
  for (const [index, entry] of stamps.entries()) {
    const ticks = entry.best_effort_timestamp;
    const defined = presentationTime(index, source.rate);
    if (ticks === undefined || !Number.isSafeInteger(ticks))
      throw new Error("missing_presentation_time");
    const time = (ticks * unit) / frequency;
    const drift = Math.abs(time - defined.numerator / defined.denominator);
    if (time <= previous || drift > PTS_TOLERANCE_SECONDS)
      throw new Error("presentation_time_drift");
    previous = time;
    maxDriftSeconds = Math.max(drift, maxDriftSeconds);
  }
  const duration = Number(info.format?.duration);
  const target = (source.count * source.rate.denominator) / source.rate.numerator;
  if (!Number.isFinite(duration) || Math.abs(duration - target) > DURATION_TOLERANCE_SECONDS)
    throw new Error("video_duration_mismatch");
  const frameBytes = source.width * source.height * 3;
  const partial = Buffer.alloc(frameBytes);
  let fill = 0,
    index = 0;
  await tool.encode(
    [
      "-v",
      "error",
      "-nostdin",
      "-xerror",
      "-i",
      "derivative.mkv",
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
      cwd,
      signal,
      cap: frameBytes * source.count,
      consume(chunk) {
        let at = 0;
        while (at < chunk.length) {
          const length = Math.min(frameBytes - fill, chunk.length - at);
          chunk.copy(partial, fill, at, at + length);
          at += length;
          fill += length;
          if (fill === frameBytes) {
            if (sha256(partial) !== expected[index]) throw new Error("decoded_pixels_mismatch");
            index++;
            fill = 0;
          }
        }
      },
    },
  );
  if (fill !== 0 || index !== expected.length) throw new Error("decoded_pixels_mismatch");
  let audioResult: {
    sampleRate: number;
    samples: number;
    driftSeconds: number;
    codecDelaySamples: 0;
  } | null = null;
  if (audio !== null) {
    if (
      sound?.codec_name !== "pcm_s16le" ||
      sound.sample_rate !== String(AUDIO_RATE) ||
      sound.channels !== 1
    )
      throw new Error("unexpected_audio_stream");
    const start = Number(sound.start_time),
      videoStart = Number(video.start_time);
    if (
      !Number.isFinite(start) ||
      !Number.isFinite(videoStart) ||
      Math.abs(start - videoStart) > PTS_TOLERANCE_SECONDS
    )
      throw new Error("audio_clock_drift");
    const audioClock = (sound.time_base ?? "").split("/").map(Number);
    const audioFrames = (info.frames ?? []).filter(({ media_type }) => media_type === "audio");
    let samples = 0;
    for (const audioFrame of audioFrames) {
      const { best_effort_timestamp: ticks, nb_samples: length } = audioFrame as {
        best_effort_timestamp?: number;
        nb_samples?: number;
      };
      const pts =
        ticks === undefined ? NaN : (ticks * (audioClock[0] ?? NaN)) / (audioClock[1] ?? NaN);
      if (
        !Number.isFinite(pts) ||
        Math.abs(pts - start - samples / AUDIO_RATE) > PTS_TOLERANCE_SECONDS ||
        length === undefined ||
        !Number.isSafeInteger(length) ||
        length < 1
      )
        throw new Error("audio_clock_drift");
      samples += length;
    }
    const chunks: Buffer[] = [];
    await tool.encode(
      [
        "-v",
        "error",
        "-nostdin",
        "-xerror",
        "-i",
        "derivative.mkv",
        "-map",
        "0:a:0",
        "-f",
        "s16le",
        "-acodec",
        "pcm_s16le",
        "pipe:1",
      ],
      {
        cwd,
        signal,
        cap: audio.length,
        consume(chunk) {
          chunks.push(chunk);
        },
      },
    );
    if (!Buffer.concat(chunks).equals(audio) || samples * 2 !== audio.length)
      throw new Error("decoded_audio_mismatch");
    audioResult = {
      sampleRate: AUDIO_RATE,
      samples,
      driftSeconds: Math.abs(start - videoStart),
      codecDelaySamples: 0,
    };
  }
  return {
    frames: index,
    duration,
    maxDriftSeconds,
    clock: video.time_base,
    first: expected[0],
    last: expected.at(-1),
    pixels: "exact-rgb24" as const,
    transferTag: video.color_transfer ?? "project-metadata",
    audio: audioResult,
  };
}

export interface ExportOptions {
  readonly root: string;
  readonly name: string;
  readonly pins: MediaToolPins;
  readonly approved: (pins: MediaToolPins) => boolean;
  readonly rights: { readonly source: string; readonly localDerivative: boolean };
  readonly wallMs: number;
  readonly audio: Calibration | null;
  readonly signal?: AbortSignal;
}

export async function exportVideo(source: VideoSource, config: ExportOptions) {
  checkSource(source);
  if (
    !/^[a-z][a-z0-9-]{0,47}$/u.test(config.name) ||
    config.rights.source !== source.approvedBrief ||
    !config.rights.localDerivative ||
    !Number.isSafeInteger(config.wallMs) ||
    config.wallMs < 100 ||
    config.wallMs > 120_000
  )
    throw new Error("video_export_denied");
  const signals = [AbortSignal.timeout(config.wallMs), ...(config.signal ? [config.signal] : [])];
  const signal = AbortSignal.any(signals);
  signal.throwIfAborted();
  const audio = config.audio === null ? null : Buffer.from(config.audio.pcmS16le);
  if (
    config.audio !== null &&
    (config.audio.source !== source.digest ||
      (config.audio.original as unknown) !== true ||
      (config.audio.sampleRate as number) !== AUDIO_RATE ||
      audio?.length !==
        2 *
          Math.round(
            ((source.count * source.rate.denominator) / source.rate.numerator) * AUDIO_RATE,
          ) ||
      audio.length > 2 * AUDIO_RATE * 25)
  )
    throw new Error("invalid_calibration_source");
  const budget = BigInt(
    source.width * source.height * source.count * 6 + (audio?.length ?? 0) * 2 + 4 * 1024 * 1024,
  );
  const space = await statfs(config.root, { bigint: true });
  if (space.bavail * space.bsize < budget || budget > BigInt(DECODE_LIMIT * 2))
    throw new Error("video_storage_limit");
  const work = await mkdtemp(join(config.root, ".video-work-"));
  try {
    const tool = await admitTools(config.pins, config.approved, work, signal);
    if (audio !== null)
      await writeFile(join(work, "calibration.pcm"), audio, { flag: "wx", mode: 0o600 });
    const frameDigests: string[] = [];
    const validation: { error: unknown } = { error: null };
    const frames = (function* () {
      try {
        yield* opaqueFrames(source, frameDigests, signal);
      } catch (error) {
        validation.error = error;
        throw error;
      }
    })();
    try {
      await tool.encode(encodeArgs(source, audio !== null), {
        cwd: work,
        signal,
        cap: 1024,
        input: frames,
      });
    } catch (error) {
      throw validation.error ?? error;
    }
    const derivative = join(work, "derivative.mkv");
    const { size } = await stat(derivative);
    if (size < 1 || BigInt(size) > budget) throw new Error("video_storage_limit");
    const decoded = await inspectVideoFile(tool, work, source, frameDigests, audio, signal);
    const output = await fileDigest(derivative);
    const receipt = {
      version: 1 as const,
      evidenceClass: "observed" as const,
      status: "decoded" as const,
      source: source.digest,
      approvedBrief: source.approvedBrief,
      rate: source.rate,
      decoded,
      output,
      container: "matroska",
      codec: "ffv1",
      colour: "opaque-srgb-rgb-full",
      alpha: "opaque",
      toolchain: { pins: tool.pins, encoder: tool.version, probe: tool.probeVersion },
      captions: source.captions,
    };
    const digest = structuredDigest("art-video/v1/decode-receipt", receipt);
    const folder = join(config.root, config.name);
    const published = join(folder, "video.mkv");
    const project = {
      version: 1,
      source: source.digest,
      approvedBrief: source.approvedBrief,
      ...source.editable,
    };
    await mkdir(folder, { mode: 0o700 });
    try {
      await writeFile(join(folder, "project.json"), JSON.stringify(project, null, 2) + "\n", {
        flag: "wx",
        mode: 0o600,
      });
      await writeFile(
        join(folder, "captions.json"),
        JSON.stringify(source.captions, null, 2) + "\n",
        { flag: "wx", mode: 0o600 },
      );
      await writeFile(
        join(folder, "manifest.json"),
        JSON.stringify({ ...receipt, digest }, null, 2) + "\n",
        { flag: "wx", mode: 0o600 },
      );
      signal.throwIfAborted();
      await link(derivative, published);
    } catch (error) {
      await rm(folder, { force: true, recursive: true });
      throw error;
    }
    return { ...receipt, file: published, digest };
  } finally {
    await rm(work, { force: true, recursive: true });
  }
}
