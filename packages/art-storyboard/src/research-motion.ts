import { compileStoryboard, type Storyboard } from "./timeline.ts";

/** Project approved spatial action timing onto observed adjacent frame pairs. */
export function shotMotion(storyboard: Storyboard) {
  const { story, ranges, digest } = compileStoryboard(storyboard);
  const cuts = story.shots
    .filter(({ transition }) => transition === "cut")
    .map(({ start }) => start);
  const cut = new Set(cuts);
  const active = new Uint8Array(story.frames);
  for (const { start, end, action } of ranges) {
    if (action.from === action.to || !["x", "y", "angle", "scale", "zoom"].includes(action.channel))
      continue;
    const first = action.easing === "hold" ? end : start + 1;
    for (let frame = first; frame <= end && frame < story.frames; frame++)
      if (!cut.has(frame)) active[frame] = 1;
  }
  const moving: [number, number][] = [];
  let start: number | null = null;
  for (let frame = 1; frame <= story.frames; frame++) {
    if (active[frame] === 1) {
      start ??= frame - 1;
    } else if (start !== null) {
      moving.push([start, frame]);
      start = null;
    }
  }
  return { version: 1 as const, shot: digest, frames: story.frames, cuts, moving };
}

export function rejectFrozenMotion(plan: ReturnType<typeof shotMotion>, hashes: readonly string[]) {
  if (hashes.length !== plan.frames) throw new Error("motion_frame_count_mismatch");
  if (
    plan.moving.some(([start, end]) =>
      hashes.slice(start + 1, end).every((hash) => hash === hashes[start]),
    )
  )
    throw new Error("frozen_requested_motion");
}
