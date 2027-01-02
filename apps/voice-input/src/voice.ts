export type VoiceState =
  | "idle"
  | "requested"
  | "recording"
  | "paused"
  | "processing"
  | "review"
  | "accepted"
  | "discarded"
  | "denied";

export interface Consent {
  readonly purpose: "artist_brief";
  readonly transcribe: boolean;
  readonly expiresAtMs: number;
}

export interface Clip {
  readonly handle: string;
  readonly format: "pcm16";
  readonly channels: number;
  readonly durationMs: number;
  readonly bytes: number;
  dispose(): void;
}

export interface Capture {
  pause(): void;
  resume(): void;
  stop(): void;
  finish(): Promise<Clip>;
}

export interface Segment {
  readonly id: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly language: string;
  readonly text: string;
  readonly ambiguity: "number" | "exclusion" | "term" | "clipped" | "overlap" | "low_signal" | null;
  readonly alternatives: readonly string[];
  readonly uncertainty?:
    | { readonly kind: "unavailable" }
    | { readonly kind: "decoder_log_probability"; readonly value: number };
}

export interface SpeechResult {
  readonly schemaVersion?: 1;
  readonly evidenceClass: "synthetic" | "observed";
  readonly segments: readonly Segment[];
  readonly nonSpeech: readonly (readonly [number, number])[];
  readonly modelVersion: string;
  readonly runtimeVersion: string;
}

interface Review extends SpeechResult {
  readonly revision: number;
}

export interface VoicePorts {
  readonly now: () => number;
  readonly after: (ms: number, fn: () => void) => () => void;
  readonly capture: (signal: AbortSignal, lost: () => void) => Promise<Capture>;
  readonly transcribe: (handle: string, signal: AbortSignal) => Promise<SpeechResult>;
  /** Trust belongs to the host, never to the decoder's declared evidence class. */
  readonly verifyLocal?: (handle: string, result: SpeechResult) => boolean;
}

const LABELS: Record<VoiceState, string> = {
  idle: "Voice input idle",
  requested: "Waiting for voice input",
  recording: "Recording",
  paused: "Recording paused",
  processing: "Transcribing",
  review: "Review transcript",
  accepted: "Transcript accepted",
  discarded: "Voice input discarded",
  denied: "Voice input unavailable",
};

const validText = (text: string) => text.length > 0 && text.length <= 2048 && text.isWellFormed();
const disposeClip = (clip: Clip): boolean => {
  try {
    clip.dispose();
    return true;
  } catch {
    return false;
  }
};
const validClip = (clip: Clip) =>
  clip.handle.length <= 96 &&
  /^[A-Za-z0-9_-]+$/u.test(clip.handle) &&
  (clip.format as unknown) === "pcm16" &&
  [1, 2].includes(clip.channels) &&
  Number.isSafeInteger(clip.durationMs) &&
  clip.durationMs > 0 &&
  clip.durationMs <= 60_000 &&
  Number.isSafeInteger(clip.bytes) &&
  clip.bytes > 0 &&
  clip.bytes <= 8_000_000;

function readSegments(input: readonly Segment[], durationMs: number): Segment[] {
  if (input.length === 0 || input.length > 64) throw new Error("empty_or_invalid_transcript");
  const segments = structuredClone(input) as Segment[];
  const seen = new Set<string>();
  let end = 0;
  let length = 0;
  for (const segment of segments) {
    length += segment.text.length + 1;
    if (
      seen.has(segment.id) ||
      !/^[A-Za-z0-9_-]{1,48}$/u.test(segment.id) ||
      !Number.isSafeInteger(segment.startMs) ||
      !Number.isSafeInteger(segment.endMs) ||
      segment.startMs < end ||
      segment.endMs <= segment.startMs ||
      segment.endMs > durationMs ||
      !/^[a-z]{2,3}(?:-[a-zA-Z0-9]{2,8}){0,3}$/u.test(segment.language) ||
      !validText(segment.text) ||
      !segment.text.trim() ||
      length > 4096 ||
      ![null, "number", "exclusion", "term", "clipped", "overlap", "low_signal"].includes(
        segment.ambiguity,
      ) ||
      segment.alternatives.length > 4 ||
      !segment.alternatives.every(validText)
    ) {
      throw new Error("invalid_transcript");
    }
    end = segment.endMs;
    seen.add(segment.id);
  }
  return segments.map(
    ({ id, startMs, endMs, language, text, ambiguity, alternatives, uncertainty }) => ({
      id,
      startMs,
      endMs,
      language,
      text,
      ambiguity,
      alternatives,
      ...(uncertainty?.kind === "decoder_log_probability" &&
      Number.isFinite(uncertainty.value) &&
      uncertainty.value >= -100 &&
      uncertainty.value <= 0
        ? { uncertainty: { kind: "decoder_log_probability" as const, value: uncertainty.value } }
        : { uncertainty: { kind: "unavailable" as const } }),
    }),
  );
}

function silenceFor(segments: readonly Segment[], durationMs: number) {
  const spans: (readonly [number, number])[] = [];
  let end = 0;
  for (const segment of segments) {
    if (end < segment.startMs) spans.push([end, segment.startMs]);
    end = segment.endMs;
  }
  if (end < durationMs) spans.push([end, durationMs]);
  return spans;
}

/** Encapsulates a single consent-gated ephemeral capture, with any real device supplied by a host. */
export class VoiceInput {
  readonly #ports: VoicePorts;
  #state: VoiceState = "idle";
  #session: AbortController | null = null;
  #expiresAt = 0;
  #capture: Capture | null = null;
  #clip: Clip | null = null;
  #stopTimer: () => void = () => undefined;
  #review: Review | null = null;
  #undo: { review: Review; corrected: Set<string> }[] = [];
  #corrected = new Set<string>();
  #revision = 0;

  constructor(ports: VoicePorts) {
    this.#ports = ports;
  }

  status() {
    return {
      state: this.#state,
      label: LABELS[this.#state],
      ariaLive: "polite",
      typedFallback: true,
    } as const;
  }

  #active(session: AbortController): boolean {
    if (this.#session !== session || session.signal.aborted) return false;
    if (this.#ports.now() >= this.#expiresAt) {
      this.discard();
      return false;
    }
    return true;
  }

  #clear(state: VoiceState): void {
    const { capture, clip, session, stopTimer } = {
      capture: this.#capture,
      clip: this.#clip,
      session: this.#session,
      stopTimer: this.#stopTimer,
    };
    this.#state = state;
    this.#session = null;
    this.#expiresAt = 0;
    this.#capture = null;
    this.#clip = null;
    this.#stopTimer = () => undefined;
    this.#review = null;
    this.#undo = [];
    this.#corrected.clear();
    session?.abort();
    try {
      stopTimer();
    } catch {
      this.#state = "denied";
    } finally {
      this.#releaseCapture(capture, clip);
    }
  }

  #releaseCapture(capture: Capture | null, clip: Clip | null): void {
    try {
      capture?.stop();
    } catch {
      this.#state = "denied";
    } finally {
      if (clip !== null && !disposeClip(clip)) this.#state = "denied";
    }
  }

  #request(consent: Consent): AbortController | null {
    if (this.#session !== null) return null;
    const remaining = consent.expiresAtMs - this.#ports.now();
    if (
      (consent.purpose as unknown) !== "artist_brief" ||
      (consent.transcribe as unknown) !== true ||
      !Number.isFinite(remaining) ||
      remaining <= 0 ||
      remaining > 120_000
    ) {
      this.#clear("denied");
      return null;
    }
    const session = new AbortController();
    this.#session = session;
    this.#expiresAt = consent.expiresAtMs;
    this.#state = "requested";
    try {
      this.#stopTimer = this.#ports.after(remaining, () => {
        if (this.#session === session) this.discard();
      });
      return session;
    } catch {
      this.#clear("denied");
      return null;
    }
  }

  async begin(consent: Consent): Promise<void> {
    const session = this.#request(consent);
    if (!session) return;
    try {
      const capture = await this.#ports.capture(session.signal, () => {
        if (this.#active(session)) this.#clear("denied");
      });
      if (!this.#active(session)) {
        capture.stop();
        return;
      }
      this.#capture = capture;
      this.#state = "recording";
    } catch {
      if (this.#active(session)) this.#clear("denied");
    }
  }

  togglePause(): void {
    const capture = this.#capture;
    if (capture === null || this.#session === null || !this.#active(this.#session)) return;
    try {
      if (this.#state === "recording") {
        capture.pause();
        this.#state = "paused";
      } else if (this.#state === "paused") {
        capture.resume();
        this.#state = "recording";
      }
    } catch {
      this.#clear("denied");
    }
  }

  async toggle(consent: Consent): Promise<void> {
    if (this.#state === "recording" || this.#state === "paused") return this.stop();
    if (
      this.#state === "idle" ||
      this.#state === "denied" ||
      this.#state === "discarded" ||
      this.#state === "accepted"
    ) {
      await this.begin(consent);
    }
  }

  async stop(): Promise<void> {
    const capture = this.#capture;
    const session = this.#session;
    if (
      !capture ||
      !session ||
      !this.#active(session) ||
      (this.#state !== "recording" && this.#state !== "paused")
    )
      return;
    this.#state = "processing";
    try {
      const clip = await capture.finish();
      if (this.#capture === capture) {
        this.#capture = null;
        try {
          capture.stop();
        } catch {
          disposeClip(clip);
          throw new Error("capture_stop_failed");
        }
      }
      await this.#process(clip, session);
    } catch {
      if (this.#active(session)) this.#clear("denied");
    }
  }

  async useLocalClip(clip: Clip, consent: Consent): Promise<void> {
    const session = this.#request(consent);
    if (!session) {
      disposeClip(clip);
      return;
    }
    await this.#process(clip, session);
  }

  async useLocalWave(
    read: (signal: AbortSignal) => Promise<Uint8Array>,
    importWave: (wave: Uint8Array) => Clip,
    consent: Consent,
  ): Promise<void> {
    const session = this.#request(consent);
    if (!session) return;
    this.#state = "processing";
    let wave: Uint8Array | undefined;
    try {
      wave = await read(session.signal);
      if (!this.#active(session)) return;
      const clip = importWave(wave);
      wave.fill(0);
      await this.#process(clip, session);
    } catch {
      if (this.#active(session)) this.#clear("denied");
    } finally {
      wave?.fill(0);
    }
  }

  async #process(clip: Clip, session: AbortController): Promise<void> {
    if (!this.#active(session)) {
      disposeClip(clip);
      return;
    }
    this.#clip = clip;
    this.#state = "processing";
    try {
      if (!validClip(clip)) throw new Error("invalid_clip");
      const result = await this.#ports.transcribe(clip.handle, session.signal);
      if (!this.#active(session)) return;
      if (
        (result.schemaVersion !== undefined && (result.schemaVersion as unknown) !== 1) ||
        (result.evidenceClass !== "synthetic" &&
          ((result.evidenceClass as unknown) !== "observed" ||
            result.schemaVersion === undefined ||
            (this.#ports.verifyLocal?.(clip.handle, result) as unknown) !== true)) ||
        !/^[A-Za-z0-9_.-]{1,64}$/u.test(result.modelVersion) ||
        !/^[A-Za-z0-9_.-]{1,64}$/u.test(result.runtimeVersion) ||
        result.nonSpeech.length > 65 ||
        result.nonSpeech.some(
          ([start, end], i) =>
            !Number.isSafeInteger(start) ||
            !Number.isSafeInteger(end) ||
            start < (result.nonSpeech[i - 1]?.[1] ?? 0) ||
            end <= start ||
            end > clip.durationMs,
        )
      ) {
        throw new Error("invalid_transcript_metadata");
      }
      const segments = readSegments(result.segments, clip.durationMs);
      const gaps = silenceFor(segments, clip.durationMs);
      if (
        gaps.length !== result.nonSpeech.length ||
        gaps.some(
          ([start, end], i) => start !== result.nonSpeech[i]?.[0] || end !== result.nonSpeech[i][1],
        )
      ) {
        throw new Error("invalid_non_speech");
      }
      if (!this.#active(session)) return;
      this.#clip = null;
      if (!disposeClip(clip)) throw new Error("audio_discard_failed");
      this.#review = {
        revision: ++this.#revision,
        evidenceClass: result.evidenceClass,
        segments,
        nonSpeech: gaps,
        modelVersion: result.modelVersion,
        runtimeVersion: result.runtimeVersion,
      };
      this.#state = "review";
    } catch {
      if (this.#active(session)) this.#clear("denied");
    } finally {
      if (this.#clip === clip) {
        this.#clip = null;
        if (!disposeClip(clip)) this.#clear("denied");
      }
    }
  }

  draft(): Review | null {
    if (this.#session !== null) this.#active(this.#session);
    return structuredClone(this.#review);
  }

  correct(revision: number, id: string, replacement: string): void {
    if (this.#session === null || !this.#active(this.#session)) throw new Error("stale_transcript");
    const review = this.#review;
    if (!review || review.revision !== revision) throw new Error("stale_transcript");
    if (
      !validText(replacement) ||
      !replacement.trim() ||
      !review.segments.some((segment) => segment.id === id)
    ) {
      throw new Error("invalid_correction");
    }
    const segments = review.segments.map((segment) =>
      segment.id === id
        ? {
            ...segment,
            text: replacement,
            ambiguity: null,
            alternatives: [],
            uncertainty: { kind: "unavailable" as const },
          }
        : segment,
    );
    if (segments.map(({ text }) => text).join(", ").length > 4096)
      throw new Error("invalid_correction");
    if (this.#undo.length === 32) this.#undo.shift();
    this.#undo.push({ review, corrected: new Set(this.#corrected) });
    this.#corrected.add(id);
    this.#review = { ...review, revision: ++this.#revision, segments };
  }

  acknowledge(revision: number, id: string): void {
    if (this.#session === null || !this.#active(this.#session)) throw new Error("stale_transcript");
    const review = this.#review;
    if (!review || review.revision !== revision) throw new Error("stale_transcript");
    if (!review.segments.some((part) => part.id === id && part.ambiguity !== null))
      throw new Error("missing_segment_review");
    if (this.#undo.length === 32) this.#undo.shift();
    this.#undo.push({ review, corrected: new Set(this.#corrected) });
    this.#review = {
      ...review,
      revision: ++this.#revision,
      segments: review.segments.map((part) =>
        part.id === id ? { ...part, ambiguity: null } : part,
      ),
    };
  }

  undoCorrection(revision: number): boolean {
    if (this.#session === null || !this.#active(this.#session)) throw new Error("stale_transcript");
    if (this.#review?.revision !== revision) throw new Error("stale_transcript");
    const previous = this.#undo.pop();
    if (!previous) return false;
    this.#corrected = previous.corrected;
    this.#review = { ...previous.review, revision: ++this.#revision };
    return true;
  }

  accept(revision: number) {
    if (this.#session === null || !this.#active(this.#session)) throw new Error("stale_transcript");
    const review = this.#review;
    if (!review || review.revision !== revision || this.#state !== "review")
      throw new Error("stale_transcript");
    if (review.segments.some(({ ambiguity }) => ambiguity !== null))
      throw new Error("transcript_needs_review");
    const language = review.segments[0]?.language;
    if (language === undefined) throw new Error("empty_transcript");
    const corrected: (readonly [number, number])[] = [];
    let offset = 0;
    for (const { id, text } of review.segments) {
      if (this.#corrected.has(id)) corrected.push([offset, offset + text.length]);
      offset += text.length + 2;
    }
    const accepted = {
      mode: "reviewed_voice" as const,
      language,
      sourceLanguages: [...new Set(review.segments.map((segment) => segment.language))],
      corrected,
      text: review.segments.map(({ text }) => text).join(", "),
    };
    this.#clear("accepted");
    return accepted;
  }

  /** Also used on disconnect, page close and consent withdrawal. */
  discard(): void {
    this.#clear("discarded");
  }
}
