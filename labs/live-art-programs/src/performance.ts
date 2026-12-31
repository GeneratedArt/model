import { parseScore, sampleForFrame, type Score } from "./score.ts";

type CandidateReceipt = {
  readonly outcome: "verified" | "refused";
  readonly digest: string;
  readonly finite: boolean;
  readonly peak: number;
};

type CompileCandidate = (disposable: Score, digest: string) => Promise<CandidateReceipt>;

export class Performance {
  #active;
  #pending: { at: number; ready: ReturnType<typeof parseScore> } | undefined;
  #previous: ReturnType<typeof parseScore> | undefined;
  #cursor = 0;
  #paused = false;
  #generation = 0;
  #lastFrame = -1;
  #dropped = 0;

  constructor(score: unknown) {
    this.#active = parseScore(score);
  }

  get status() {
    return {
      cursor: this.#cursor,
      paused: this.#paused,
      current: this.#active.digest,
      staged: this.#pending?.at ?? null,
      rollback: this.#previous?.digest ?? null,
      droppedFrames: this.#dropped,
      rate: this.#active.score.sampleRate,
    };
  }

  async stage(proposal: unknown, at: number, compile: CompileCandidate): Promise<boolean> {
    const serial = ++this.#generation;
    try {
      const next = parseScore(proposal);
      const current = this.#active.score;
      if (
        !current.editBoundaries.includes(at) ||
        at <= this.#cursor ||
        next.score.sampleRate !== current.sampleRate ||
        next.score.frames !== current.frames ||
        next.score.fps[0] !== current.fps[0] ||
        next.score.fps[1] !== current.fps[1]
      )
        return false;
      const observation = await compile(structuredClone(next.score), next.digest);
      if (
        serial !== this.#generation ||
        at <= this.#cursor ||
        observation.digest !== next.digest ||
        observation.outcome !== "verified" ||
        !observation.finite ||
        !Number.isFinite(observation.peak) ||
        observation.peak < 0 ||
        observation.peak > 0.96
      )
        return false;
      this.#pending = { at, ready: next };
      return true;
    } catch {
      return false;
    }
  }

  pause(paused = true) {
    this.#paused = paused;
  }

  advance(samples: number) {
    if (!Number.isSafeInteger(samples) || samples < 0 || samples > 4096)
      throw new Error("block_budget");
    if (this.#paused) return [];
    const start = this.#cursor;
    const end = Math.min(start + samples, this.#active.score.frames);
    if (this.#pending && start <= this.#pending.at && this.#pending.at < end) {
      const cut = this.#pending.at;
      const before = this.#active.digest;
      this.#previous = this.#active;
      this.#active = this.#pending.ready;
      this.#pending = undefined;
      this.#cursor = end;
      return [
        { from: start, to: cut, digest: before },
        { from: cut, to: end, digest: this.#active.digest },
      ].filter((block) => block.to > block.from);
    }
    this.#cursor = end;
    return start === end ? [] : [{ from: start, to: end, digest: this.#active.digest }];
  }

  rollback(at: number) {
    if (!this.#previous || at <= this.#cursor || !this.#active.score.editBoundaries.includes(at))
      return false;
    this.#generation++;
    this.#pending = { at, ready: this.#previous };
    return true;
  }

  display(frame: number) {
    if (!Number.isSafeInteger(frame) || frame <= this.#lastFrame) throw new Error("frame_order");
    const sample = sampleForFrame(frame, this.#active.score);
    this.#dropped += Math.max(0, frame - this.#lastFrame - 1);
    this.#lastFrame = frame;
    return {
      sample,
      referenceAudioCursor: this.#cursor,
      digest: this.#active.digest,
      droppedFrames: this.#dropped,
    };
  }
}
