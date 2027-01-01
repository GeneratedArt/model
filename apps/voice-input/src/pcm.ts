import type { Clip } from "./voice.ts";

interface Entry {
  readonly pcm: Uint8Array;
  readonly durationMs: number;
  leased: boolean;
}

const MAX_PCM_BYTES = 60_000 * 32;

/** Session-local PCM handles for the approved worker. The backing buffer is zeroed on disposal. */
export class EphemeralAudio {
  readonly #entries = new Map<string, Entry>();

  store(pcm: Uint8Array): Clip {
    if (
      this.#entries.size >= 1 ||
      pcm.byteLength < 32 ||
      pcm.byteLength > MAX_PCM_BYTES ||
      pcm.byteLength % 2 !== 0
    )
      throw new Error("invalid_audio_extent");
    const handle = crypto.randomUUID();
    const entry: Entry = {
      pcm: Uint8Array.from(pcm),
      durationMs: Math.floor(pcm.byteLength / 32),
      leased: false,
    };
    this.#entries.set(handle, entry);
    return {
      handle,
      format: "pcm16",
      channels: 1,
      durationMs: entry.durationMs,
      bytes: entry.pcm.byteLength,
      dispose: () => {
        entry.pcm.fill(0);
        this.#entries.delete(handle);
      },
    };
  }

  /** The local worker must consume this lease without retaining copies beyond the call. */
  async use<T>(
    handle: string,
    signal: AbortSignal,
    consume: (pcm: Uint8Array, durationMs: number) => Promise<T>,
  ): Promise<T> {
    signal.throwIfAborted();
    const entry = this.#entries.get(handle);
    if (entry === undefined || entry.leased) throw new Error("invalid_audio_handle");
    entry.leased = true;
    const discard = () => {
      entry.pcm.fill(0);
      this.#entries.delete(handle);
    };
    signal.addEventListener("abort", discard, { once: true });
    try {
      const result = await consume(entry.pcm, entry.durationMs);
      signal.throwIfAborted();
      if (!this.#entries.has(handle)) throw new Error("invalid_audio_handle");
      return result;
    } finally {
      signal.removeEventListener("abort", discard);
      discard();
    }
  }

  /** Accept the worker's exact PCM16/mono/16 kHz WAV profile. No decoder or metadata parsing. */
  importWave(input: Uint8Array): Clip {
    if (input.byteLength < 76 || input.byteLength > MAX_PCM_BYTES + 44)
      throw new Error("invalid_wave_extent");
    const bytes = new DataView(input.buffer, input.byteOffset, input.byteLength);
    const u16 = (offset: number) => bytes.getUint16(offset, true);
    const u32 = (offset: number) => bytes.getUint32(offset, true);
    if (
      u32(0) !== 0x46464952 ||
      u32(4) !== input.byteLength - 8 ||
      u32(8) !== 0x45564157 ||
      u32(12) !== 0x20746d66 ||
      u32(16) !== 16 ||
      u16(20) !== 1 ||
      u16(22) !== 1 ||
      u32(24) !== 16000 ||
      u32(28) !== 32000 ||
      u16(32) !== 2 ||
      u16(34) !== 16 ||
      u32(36) !== 0x61746164 ||
      u32(40) !== input.byteLength - 44
    )
      throw new Error("unsupported_wave_profile");
    return this.store(input.subarray(44));
  }
}
