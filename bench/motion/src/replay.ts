import {
  checkRate,
  presentationTime,
  type Rate,
} from "../../../packages/art-storyboard/src/timeline.ts";
import { simulate, type Timeline } from "./timeline.ts";

export type MotionReplay = ReturnType<typeof simulate>;

/** Evaluate a presentation timestamp on the simulation clock without a cumulative float tick. */
export function motionAt(replay: MotionReplay, frame: number, rate: Rate) {
  const stamp = presentationTime(frame, rate);
  const numerator = stamp.numerator * 120;
  const tick = Math.floor(numerator / stamp.denominator);
  const remainder = numerator % stamp.denominator;
  const before = replay.samples[tick];
  const after = replay.samples[tick + Number(remainder !== 0)];
  if (before === undefined || after === undefined) throw new Error("motion_time_outside_trace");
  const fraction = remainder / stamp.denominator;
  const interpolate = (a: number, b: number) => a + (b - a) * fraction;
  return {
    stamp,
    tick,
    remainder,
    denominator: stamp.denominator,
    // Input transitions are discrete. An unavailable left sample cannot produce live feedback.
    available: before.available,
    generation: before.generation,
    inputCount: before.inputCount,
    viewport: before.viewport,
    displacement: interpolate(before.x, after.x) / 32768 - 1,
    velocity: interpolate(before.velocity, after.velocity) / 65536,
    energy: interpolate(before.energy, after.energy) / 65535,
  };
}

export function prepareMotion(trace: Timeline, count: number, rate: Rate, signal?: AbortSignal) {
  checkRate(rate);
  if (!Number.isSafeInteger(count) || count < 2 || count > 720)
    throw new Error("invalid_motion_frame_count");
  const end = presentationTime(count, rate);
  if (trace.ticks !== Math.ceil((end.numerator * 120) / end.denominator))
    throw new Error("motion_trace_duration_mismatch");
  const replay = simulate(trace, signal);
  return { replay, rate: { ...rate }, count };
}

/** A paused cursor does not integrate. Seeking addresses the immutable replay, including after a reset. */
export function motionTransport(prepared: ReturnType<typeof prepareMotion>, reduceMotion = false) {
  let index = 0;
  let playing = false;
  const sample = () => ({
    index,
    playing,
    state: motionAt(prepared.replay, reduceMotion ? 0 : index, prepared.rate),
  });
  return {
    sample,
    play() {
      playing = !reduceMotion && index < prepared.count - 1;
      return sample();
    },
    pause() {
      playing = false;
      return sample();
    },
    seek(frame: number) {
      if (!Number.isSafeInteger(frame) || frame < 0 || frame >= prepared.count)
        throw new Error("invalid_motion_seek");
      index = frame;
      if (index === prepared.count - 1) playing = false;
      return sample();
    },
    advance() {
      if (playing && ++index === prepared.count - 1) playing = false;
      return sample();
    },
  };
}
