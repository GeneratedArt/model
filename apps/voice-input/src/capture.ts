import type { EphemeralAudio } from "./pcm.ts";
import type { VoicePorts } from "./voice.ts";

interface PcmDevice {
  readonly sampleRate: number;
  readonly channels: number;
  close(): void;
}

type OpenDevice = (
  accept: (samples: Float32Array) => void,
  lost: () => void,
  signal: AbortSignal,
) => Promise<PcmDevice>;

/** Bind a local device to the consent-gated controller. The device transfers ownership of chunks. */
export function bindPcmCapture(audio: EphemeralAudio, open: OpenDevice): VoicePorts["capture"] {
  return async (signal, lost) => {
    signal.throwIfAborted();
    const staged = new Uint8Array(60_000 * 32);
    const pcm = new DataView(staged.buffer);
    let used = 0;
    let paused = false;
    let closed = false;
    let device: PcmDevice | undefined;
    const stop = () => {
      if (closed) return;
      closed = true;
      staged.fill(0);
      signal.removeEventListener("abort", stop);
      device?.close();
    };
    const fail = () => {
      try {
        stop();
      } finally {
        lost();
      }
    };
    signal.addEventListener("abort", stop, { once: true });
    try {
      device = await open(
        (samples) => {
          try {
            if (paused || closed) return;
            if (samples.length > (staged.byteLength - used) / 2) {
              fail();
              return;
            }
            for (const sample of samples) {
              if (!Number.isFinite(sample)) {
                fail();
                return;
              }
              const amplitude = Math.max(-1, Math.min(1, sample));
              pcm.setInt16(used, amplitude * (amplitude < 0 ? 32768 : 32767), true);
              used += 2;
            }
          } finally {
            samples.fill(0);
          }
        },
        fail,
        signal,
      );
      if (signal.aborted || (closed as unknown) === true) {
        device.close();
        throw new Error("capture_ended");
      }
      if (device.sampleRate !== 16000 || device.channels !== 1)
        throw new Error("unsupported_capture_format");
      return {
        pause() {
          paused = true;
        },
        resume() {
          paused = false;
        },
        stop,
        finish() {
          if (closed) return Promise.reject(new Error("capture_ended"));
          const clip = audio.store(staged.subarray(0, used - (used % 32)));
          try {
            stop();
          } catch (error) {
            clip.dispose();
            throw error;
          }
          return Promise.resolve(clip);
        },
      };
    } catch (error) {
      stop();
      throw error;
    }
  };
}
