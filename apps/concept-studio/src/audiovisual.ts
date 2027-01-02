import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { sha256 } from "../../../packages/contracts/src/index.ts";
import { openDataDir } from "../../../packages/evidence-store/src/data-dir.ts";
import {
  dispatchWorkflow,
  type ArtWorkflow,
} from "../../../packages/art-output-plans/src/workflow.ts";
import { type Bundle, studioWorkflow, verify } from "./index.ts";
import { inspectLoop } from "./video.ts";

const FFMPEG = "/usr/bin/ffmpeg";
const FFPROBE = "/usr/bin/ffprobe";
const FRAME_BYTES = 80 * 80 * 3;
const execute = promisify(execFile);

/** Mux a separately authorized original PCM soundtrack. No audio is generated or played here. */
export async function renderAudiovisual(
  bundle: Bundle,
  audio: {
    readonly wav: Uint8Array;
    readonly audioDigest: string;
    readonly audioRightsDigest: string;
    readonly sampleRate: 44100 | 48000;
  },
  approvedDigest: string,
  authorize: (workflow: ArtWorkflow) => boolean,
  privateRoot: string,
  signal: AbortSignal,
) {
  if (!verify(bundle)) throw new Error("invalid_studio_lineage");
  if (audio.wav.byteLength < 48 || audio.wav.byteLength > 1_152_044)
    throw new Error("invalid_audio_extent");
  const input = Buffer.from(audio.wav);
  if (sha256(input) !== audio.audioDigest) throw new Error("audio_digest_mismatch");
  const workflow = studioWorkflow(
    bundle.program.seed,
    {
      audioDigest: audio.audioDigest,
      audioRightsDigest: audio.audioRightsDigest,
      sampleRate: audio.sampleRate,
    },
    bundle.settings.workflow.syntheticInput,
  );
  return dispatchWorkflow(
    bundle.approval,
    workflow,
    approvedDigest,
    authorize,
    async (plan, active) => {
      const soundtrack = plan.soundtrack;
      if (soundtrack === null) throw new Error("missing_audiovisual_plan");
      const rate = soundtrack.sampleRate;
      const exactBytes = soundtrack.expectedSamples * 4;
      if (
        input.toString("ascii", 0, 4) !== "RIFF" ||
        input.toString("ascii", 8, 16) !== "WAVEfmt " ||
        input.readUInt32LE(4) !== input.length - 8 ||
        input.readUInt32LE(16) !== 16 ||
        input.readUInt16LE(20) !== 1 ||
        input.readUInt16LE(22) !== 2 ||
        input.readUInt32LE(24) !== rate ||
        input.readUInt32LE(28) !== rate * 4 ||
        input.readUInt16LE(32) !== 4 ||
        input.readUInt16LE(34) !== 16 ||
        input.toString("ascii", 36, 40) !== "data" ||
        input.readUInt32LE(40) !== input.length - 44 ||
        (input.length - 44) % 4 !== 0 ||
        input.length - 44 > exactBytes
      )
        throw new Error("unsupported_original_pcm");

      const directory = mkdtempSync(join(openDataDir(privateRoot), "studio-mux-"));
      const videoPath = join(directory, "loop.y4m");
      const audioPath = join(directory, "track.wav");
      const output = join(directory, "audiovisual.mkv");
      const options = {
        timeout: 15000,
        maxBuffer: 3_000_000,
        signal: active,
        encoding: "buffer" as const,
      };
      const ffmpeg = async (arguments_: readonly string[]) =>
        (
          await execute(
            FFMPEG,
            ["-v", "error", "-nostdin", "-threads", "1", ...arguments_],
            options,
          )
        ).stdout;
      try {
        writeFileSync(videoPath, bundle.video, { flag: "wx", mode: 0o600 });
        writeFileSync(audioPath, input, { flag: "wx", mode: 0o600 });
        await ffmpeg([
          "-n",
          "-i",
          videoPath,
          "-i",
          audioPath,
          "-map",
          "0:v:0",
          "-map",
          "1:a:0",
          "-bitexact",
          "-c:v",
          "ffv1",
          "-threads",
          "1",
          "-c:a",
          "pcm_s16le",
          "-af",
          `apad=whole_len=${soundtrack.expectedSamples}`,
          "-f",
          "matroska",
          output,
        ]);
        const picture = await ffmpeg([
          "-i",
          output,
          "-map",
          "0:v:0",
          "-f",
          "rawvideo",
          "-pix_fmt",
          "yuv444p",
          "pipe:1",
        ]);
        const sound = await ffmpeg(["-i", output, "-map", "0:a:0", "-f", "s16le", "pipe:1"]);
        const source = inspectLoop(bundle.video);
        const timings = JSON.parse(
          (
            await execute(
              FFPROBE,
              [
                "-v",
                "error",
                "-show_frames",
                "-show_entries",
                "frame=media_type,best_effort_timestamp_time,nb_samples:stream=codec_name,avg_frame_rate,start_time,sample_rate,channels:format=duration",
                "-of",
                "json",
                output,
              ],
              options,
            )
          ).stdout.toString(),
        ) as {
          frames: {
            media_type: string;
            best_effort_timestamp_time: string;
            nb_samples?: number;
          }[];
          streams: {
            codec_name: string;
            avg_frame_rate?: string;
            start_time?: string;
            sample_rate?: string;
            channels?: number;
          }[];
          format: { duration: string };
        };
        const pictureTimestamps = timings.frames.filter(({ media_type }) => media_type === "video");
        const soundTimestamps = timings.frames.filter(({ media_type }) => media_type === "audio");
        const onClock = (time: string, index: number, clock: number) =>
          Math.abs(Number(time) - index / clock) <= 0.001;
        let totalSamples = 0;
        const audioOnClock = soundTimestamps.every(({ best_effort_timestamp_time, nb_samples }) => {
          if (
            !onClock(best_effort_timestamp_time, totalSamples, rate) ||
            nb_samples === undefined ||
            !Number.isSafeInteger(nb_samples) ||
            nb_samples < 1
          )
            return false;
          totalSamples += nb_samples;
          return true;
        });
        if (
          source === null ||
          picture.length !== FRAME_BYTES * source.frames ||
          pictureTimestamps.length !== source.frames ||
          pictureTimestamps.some(
            ({ best_effort_timestamp_time }, index) =>
              !onClock(best_effort_timestamp_time, index, bundle.settings.fps),
          ) ||
          source.digests.some(
            (value, i) =>
              value !== sha256(picture.subarray(i * FRAME_BYTES, (i + 1) * FRAME_BYTES)),
          ) ||
          sound.length !== exactBytes ||
          !audioOnClock ||
          totalSamples !== soundtrack.expectedSamples ||
          !sound.subarray(0, input.length - 44).equals(input.subarray(44)) ||
          sound.subarray(input.length - 44).some((byte) => byte !== 0) ||
          timings.streams.length !== 2 ||
          timings.streams[0]?.codec_name !== "ffv1" ||
          timings.streams[0].avg_frame_rate !== "12/1" ||
          timings.streams[1]?.codec_name !== "pcm_s16le" ||
          timings.streams[1].sample_rate !== String(rate) ||
          timings.streams[1].channels !== 2 ||
          timings.streams.some(({ start_time }) => Number(start_time) !== 0) ||
          Number(timings.format.duration) !== bundle.settings.durationMs / 1000
        )
          throw new Error("audiovisual_verification_failed");
        const bytes = readFileSync(output);
        return {
          bytes,
          evidence: {
            schema: "generatedart.studio-audiovisual/v1",
            evidenceClass: "synthetic",
            execution: "ffmpeg_encode_and_decode_observed",
            workflow: plan.digest,
            audio: audio.audioDigest,
            video: bundle.receipt.video,
            artifact: sha256(bytes),
            videoFrames: source.frames,
            sampleRate: rate,
            samples: soundtrack.expectedSamples,
            paddedSamples: (sound.length - (input.length - 44)) / 4,
            durationMs: bundle.settings.durationMs,
          },
        };
      } catch (error) {
        active.throwIfAborted();
        if (error instanceof Error && error.message === "audiovisual_verification_failed")
          throw error;
        throw new Error("audiovisual_runtime_unavailable", { cause: error });
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
    signal,
  );
}
