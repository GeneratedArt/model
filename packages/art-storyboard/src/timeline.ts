import { structuredDigest } from "../../contracts/src/index.ts";

export interface Rate {
  readonly numerator: number;
  readonly denominator: number;
}
export type Origin = "explicit" | "inferred" | "artist-approved";
export interface Subject {
  readonly id: string;
  readonly box: readonly [number, number, number, number];
  readonly keepInFrame: boolean;
}
export type Channel = "x" | "y" | "scale" | "angle" | "opacity" | "light" | "zoom" | "focus";
export type Easing = "linear" | "smooth" | "hold";
export interface Action {
  readonly id: string;
  readonly target: string;
  readonly channel: Channel;
  readonly length: number;
  readonly start:
    | { readonly kind: "at"; readonly frame: number }
    | { readonly kind: "after" | "with"; readonly action: string; readonly offset: number };
  readonly from: number;
  readonly to: number;
  readonly easing: Easing;
  readonly origin: Origin;
}
export interface Shot {
  readonly id: string;
  readonly start: number;
  readonly end: number;
  readonly transition: "continuous" | "cut";
  readonly lens: "orthographic" | "perspective";
  readonly caption: string;
  readonly origin: Origin;
}
export interface Storyboard {
  readonly version: 1;
  readonly approvedBrief: string;
  readonly rate: Rate;
  readonly frames: number;
  readonly loop: boolean;
  readonly subjects: readonly Subject[];
  readonly shots: readonly Shot[];
  readonly actions: readonly Action[];
  readonly cues: readonly {
    readonly id: string;
    readonly frame: number;
    readonly origin: Origin;
  }[];
}
export interface TimingSpan {
  readonly id: string;
  readonly start: number;
  readonly end: number;
}
const pattern = /^[a-z][a-z0-9-]{0,47}$/u;
const integer = (x: number, min: number, max: number) =>
  Number.isSafeInteger(x) && x >= min && x <= max;
const between = (x: number, min: number, max: number) => Number.isFinite(x) && x >= min && x <= max;
const origins: readonly string[] = ["explicit", "inferred", "artist-approved"];
const easings: readonly string[] = ["linear", "smooth", "hold"];
const defaults: Record<Channel, number> = {
  x: 0,
  y: 0,
  scale: 1,
  angle: 0,
  opacity: 1,
  light: 1,
  zoom: 1,
  focus: 1,
};
const bounds: Record<Channel, readonly [number, number]> = {
  x: [-1, 1],
  y: [-1, 1],
  scale: [0.1, 4],
  angle: [-1440, 1440],
  opacity: [0, 1],
  light: [0, 1],
  zoom: [0.25, 4],
  focus: [0.1, 100],
};
export function checkRate(rate: Rate) {
  if (
    !integer(rate.numerator, 1, 120_000) ||
    !integer(rate.denominator, 1, 2000) ||
    !between(rate.numerator / rate.denominator, 1, 120)
  )
    throw new Error("invalid_frame_rate");
  let a = rate.numerator,
    b = rate.denominator;
  while (b !== 0) [a, b] = [b, a % b];
  if (a !== 1) throw new Error("frame_rate_not_reduced");
  return rate;
}

export function presentationTime(frame: number, rate: Rate) {
  checkRate(rate);
  if (!integer(frame, 0, 10_000)) throw new Error("invalid_frame_number");
  return { numerator: frame * rate.denominator, denominator: rate.numerator };
}

function track(action: Action) {
  return `${action.target}/${action.channel}`;
}
interface Scheduled extends TimingSpan {
  readonly action: Action;
}
interface CompiledStory {
  readonly story: Storyboard;
  readonly ranges: readonly Scheduled[];
  readonly tracks: ReadonlyMap<string, readonly Scheduled[]>;
  readonly digest: string;
}

export function compileStoryboard(input: Storyboard): CompiledStory {
  const story = structuredClone(input);
  checkRate(story.rate);
  if (
    !/^sha256:[a-f0-9]{64}$/u.test(story.approvedBrief) ||
    (story.version as unknown) !== 1 ||
    !integer(story.frames, 2, 720) ||
    typeof story.loop !== "boolean" ||
    story.subjects.length < 1 ||
    story.subjects.length > 32 ||
    story.shots.length < 1 ||
    story.shots.length > 16 ||
    story.actions.length > 128 ||
    story.cues.length > 32
  )
    throw new Error("invalid_storyboard");
  const subjects = new Set<string>();
  for (const {
    id,
    box: [x, y, w, h],
    keepInFrame,
  } of story.subjects) {
    if (
      !pattern.test(id) ||
      id === "camera" ||
      subjects.has(id) ||
      typeof keepInFrame !== "boolean" ||
      !between(x, 0, 1) ||
      !between(y, 0, 1) ||
      !between(w, 0.001, 1 - x) ||
      !between(h, 0.001, 1 - y)
    )
      throw new Error("invalid_story_subject");
    subjects.add(id);
  }
  let end = 0;
  const shotNames = new Set<string>();
  for (const shot of story.shots) {
    if (
      !pattern.test(shot.id) ||
      shotNames.has(shot.id) ||
      shot.start !== end ||
      !integer(shot.end, shot.start + 1, story.frames) ||
      !origins.includes(shot.origin) ||
      !["cut", "continuous"].includes(shot.transition) ||
      (end === 0 && shot.transition !== "continuous") ||
      !["orthographic", "perspective"].includes(shot.lens) ||
      shot.caption.length > 100 ||
      Array.from(shot.caption).some((char) => (char.codePointAt(0) ?? 0) < 32)
    ) {
      throw new Error("invalid_shot_coverage");
    }
    end = shot.end;
    shotNames.add(shot.id);
  }
  if (end !== story.frames) throw new Error("invalid_shot_coverage");
  const cues = new Set<string>();
  for (const cue of story.cues) {
    if (
      !pattern.test(cue.id) ||
      cues.has(cue.id) ||
      !integer(cue.frame, 0, story.frames - 1) ||
      !origins.includes(cue.origin)
    ) {
      throw new Error("invalid_cue");
    }
    cues.add(cue.id);
  }
  const actions = new Map<string, Action>();
  for (const action of story.actions) {
    const channels =
      action.target === "camera"
        ? ["x", "y", "zoom", "focus"]
        : ["x", "y", "scale", "angle", "opacity", "light"];
    if (
      !pattern.test(action.id) ||
      actions.has(action.id) ||
      !channels.includes(action.channel) ||
      (action.target !== "camera" && !subjects.has(action.target)) ||
      !integer(action.length, 1, story.frames) ||
      !origins.includes(action.origin) ||
      !easings.includes(action.easing) ||
      !between(action.from, ...bounds[action.channel]) ||
      !between(action.to, ...bounds[action.channel]) ||
      (action.easing === "hold" && action.from !== action.to)
    )
      throw new Error("invalid_action");
    actions.set(action.id, action);
  }
  const ready = new Map<string, Scheduled>();
  const visiting = new Set<string>();
  function schedule(action: Action): Scheduled {
    const existing = ready.get(action.id);
    if (existing !== undefined) return existing;
    if (visiting.has(action.id)) throw new Error("cyclic_timing");
    visiting.add(action.id);
    const anchor = action.start;
    let start: number;
    if (anchor.kind === "at") start = anchor.frame;
    else {
      const earlier = actions.get(anchor.action);
      if (
        !earlier ||
        !["after", "with"].includes(anchor.kind) ||
        !integer(anchor.offset, 0, story.frames)
      )
        throw new Error("unknown_timing_dependency");
      const predecessor = schedule(earlier);
      start = (anchor.kind === "after" ? predecessor.end : predecessor.start) + anchor.offset;
    }
    if (!integer(start, 0, story.frames - action.length))
      throw new Error("action_outside_timeline");
    const span = { id: action.id, start, end: start + action.length, action };
    ready.set(action.id, span);
    visiting.delete(action.id);
    return span;
  }
  const ranges = story.actions.map(schedule);
  const tracks = new Map<string, Scheduled[]>();
  for (const range of ranges) {
    const key = track(range.action);
    const part = tracks.get(key) ?? [];
    part.push(range);
    tracks.set(key, part);
  }
  const cuts = new Set(
    story.shots.filter(({ transition }) => transition === "cut").map(({ start }) => start),
  );
  for (const items of tracks.values()) {
    items.sort((a, b) => a.start - b.start);
    let earlier: Scheduled | undefined;
    for (const item of items) {
      if (earlier !== undefined && earlier.end > item.start)
        throw new Error("contradictory_overlap");
      if (earlier !== undefined && item.action.from !== earlier.action.to && !cuts.has(item.start))
        throw new Error("unmarked_pose_jump");
      earlier = item;
    }
    if (story.loop) {
      const first = items[0],
        last = items.at(-1);
      if (first === undefined || last === undefined) continue;
      const wrapAngle =
        first.action.channel === "angle" && (last.action.to - first.action.from) % 360 === 0;
      const velocity = ({ action }: Scheduled) =>
        action.easing === "linear" ? (action.to - action.from) / action.length : 0;
      if (
        (!wrapAngle && first.action.from !== last.action.to) ||
        (first.start === 0 ? velocity(first) : 0) !==
          (last.end === story.frames ? velocity(last) : 0)
      )
        throw new Error("loop_join_discontinuity");
    }
  }
  const result = {
    story,
    ranges,
    tracks,
    digest: structuredDigest("art-storyboard/v1/timeline", story),
  };
  for (let frame = 0; frame < story.frames; frame++)
    checkProjectedSubjects(story.subjects, sampleStory(result, frame));
  return result;
}

/** Validate the same protected geometry after a fixed-tick control is applied. */
export function checkProjectedSubjects(
  subjects: readonly Subject[],
  scene: Pick<ReturnType<typeof sampleStory>, "camera" | "subjects">,
) {
  for (const subject of subjects) {
    if (!subject.keepInFrame) continue;
    const pose = scene.subjects.get(subject.id);
    if (pose === undefined || pose.opacity === 0) continue;
    const [x, y, w, h] = subject.box;
    const theta = (pose.angle * Math.PI) / 180;
    const hw = (pose.scale * (Math.abs(Math.cos(theta)) * w + Math.abs(Math.sin(theta)) * h)) / 2;
    const hh = (pose.scale * (Math.abs(Math.sin(theta)) * w + Math.abs(Math.cos(theta)) * h)) / 2;
    const u = (x + w / 2 + pose.x - 0.5 - scene.camera.x) * scene.camera.zoom + 0.5;
    const v = (y + h / 2 + pose.y - 0.5 - scene.camera.y) * scene.camera.zoom + 0.5;
    if (
      u - hw * scene.camera.zoom < -1e-8 ||
      u + hw * scene.camera.zoom > 1 + 1e-8 ||
      v - hh * scene.camera.zoom < -1e-8 ||
      v + hh * scene.camera.zoom > 1 + 1e-8
    )
      throw new Error("subject_outside_frame");
  }
}

function read(items: readonly Scheduled[] | undefined, frame: number, channel: Channel) {
  const first = items?.[0];
  if (first === undefined) return defaults[channel];
  let value = first.action.from;
  for (const item of items ?? []) {
    if (item.start > frame) break;
    const { action } = item;
    if (frame >= item.end) {
      value = action.to;
      continue;
    }
    const t = (frame - item.start) / action.length;
    return (
      action.from +
      (action.to - action.from) * (action.easing === "smooth" ? t * t * (3 - 2 * t) : t)
    );
  }
  return value;
}

export function sampleStory(compiled: CompiledStory, frame: number, reduceMotion = false) {
  if (!integer(frame, 0, compiled.story.frames - 1)) throw new Error("invalid_story_frame");
  const shot = compiled.story.shots.find(({ end }) => frame < end);
  if (shot === undefined) throw new Error("invalid_shot_coverage");
  const motionFrame = reduceMotion ? shot.start : frame;
  const get = (target: string, channel: Channel) =>
    read(compiled.tracks.get(`${target}/${channel}`), motionFrame, channel);
  const camera = {
    x: get("camera", "x"),
    y: get("camera", "y"),
    zoom: get("camera", "zoom"),
    focus: get("camera", "focus"),
  };
  const subjects = new Map(
    compiled.story.subjects.map(({ id }) => [
      id,
      {
        x: get(id, "x"),
        y: get(id, "y"),
        scale: get(id, "scale"),
        angle: get(id, "angle"),
        opacity: get(id, "opacity"),
        light: get(id, "light"),
      },
    ]),
  );
  return {
    stamp: presentationTime(frame, compiled.story.rate),
    frame,
    shot,
    camera,
    subjects,
    cues: compiled.story.cues.filter((cue) => cue.frame === frame).map(({ id }) => id),
  };
}

export function retime(compiled: CompiledStory, digest: string, id: string, length: number) {
  if (compiled.digest !== digest) throw new Error("stale_timeline");
  const original = compiled.ranges.find((item) => item.id === id);
  if (original === undefined) throw new Error("unknown_action");
  const story = {
    ...compiled.story,
    actions: compiled.story.actions.map((action) =>
      action.id === id ? { ...action, length } : action,
    ),
  };
  const revised = compileStoryboard(story);
  const invalidated = revised.ranges.flatMap((next) => {
    const earlier = compiled.ranges.find((item) => item.id === next.id);
    return earlier === undefined || (earlier.start === next.start && earlier.end === next.end)
      ? []
      : [
          {
            id: next.id,
            start: Math.min(next.start, earlier.start),
            end: Math.max(next.end, earlier.end),
          },
        ];
  });
  return {
    revised,
    invalidated,
    inverse: { digest: revised.digest, id, length: original.action.length },
  };
}

/** A controlled phrase parser. Uninterpreted clauses must be resolved by the artist. */
export function timingCues(text: string) {
  if (!text.isWellFormed() || text.length > 512) throw new Error("timing_text_limit");
  return text
    .toLowerCase()
    .split(/[,;]\s*/u)
    .map((part) => {
      const found =
        /^(first|then|overlap|hold|return) ([a-z][a-z0-9-]{0,47})(?: for ([1-9][0-9]{0,2}) frames)?$/u.exec(
          part.trim(),
        );
      return found === null
        ? { status: "unresolved" as const, phrase: part.trim() }
        : {
            status: "parsed" as const,
            cue: found[1],
            subject: found[2],
            frames: found[3] === undefined ? null : Number(found[3]),
            origin: "explicit" as const,
          };
    });
}

export function orderActions(
  text: string,
  controls: readonly Omit<Action, "start" | "length" | "origin">[],
  defaultLength: number,
) {
  if (!integer(defaultLength, 1, 720)) throw new Error("invalid_default_timing");
  const cues = timingCues(text);
  if (cues.length > 32) throw new Error("timing_clause_limit");
  const registered = new Map(controls.map((action) => [action.id, action]));
  const actions: Action[] = [];
  const selected = new Set<string>();
  for (const cue of cues) {
    if (cue.status === "unresolved" || cue.subject === undefined || selected.has(cue.subject))
      throw new Error("timing_requires_review");
    const control = registered.get(cue.subject);
    if (control === undefined) throw new Error("timing_action_unapproved");
    const prior = actions.at(-1);
    if ((prior === undefined) !== (cue.cue === "first"))
      throw new Error("timing_sequence_missing_anchor");
    if (cue.cue === "hold" && control.from !== control.to) throw new Error("moving_hold");
    if (cue.cue === "return") {
      const first = actions.find(
        (action) => action.target === control.target && action.channel === control.channel,
      );
      if (first === undefined || first.from !== control.to)
        throw new Error("return_does_not_close");
    }
    const start: Action["start"] =
      prior === undefined
        ? { kind: "at", frame: 0 }
        : { kind: cue.cue === "overlap" ? "with" : "after", action: prior.id, offset: 0 };
    actions.push({
      ...control,
      start,
      length: cue.frames ?? defaultLength,
      origin: cue.frames === null ? "inferred" : "explicit",
    });
    selected.add(cue.subject);
  }
  return actions;
}
