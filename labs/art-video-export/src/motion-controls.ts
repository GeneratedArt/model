import { isPlainObject, structuredDigest } from "../../../packages/contracts/src/index.ts";
import { motionAt, prepareMotion } from "../../../bench/motion/src/replay.ts";
import type { Timeline } from "../../../bench/motion/src/timeline.ts";
import {
  checkProjectedSubjects,
  sampleStory,
  type Storyboard,
} from "../../../packages/art-storyboard/src/timeline.ts";
import type { Composition, View } from "../../concept-images/src/composition.ts";

interface Binding {
  readonly target: string;
  readonly channel: "x" | "y" | "scale" | "opacity";
  readonly input: "displacement" | "velocity" | "energy";
  readonly gain: number;
}
export interface MotionControls {
  readonly version: 1;
  readonly trace: Timeline;
  readonly bindings: readonly Binding[];
}
const closed = (value: unknown, fields: string[]) =>
  isPlainObject(value) &&
  Reflect.ownKeys(value).length === fields.length &&
  fields.every((field) =>
    Object.hasOwn(Object.getOwnPropertyDescriptor(value, field) ?? {}, "value"),
  );

export function prepareControls(spec: MotionControls, layout: Composition, story: Storyboard) {
  if (
    !closed(spec, ["version", "trace", "bindings"]) ||
    (spec.version as unknown) !== 1 ||
    spec.bindings.length < 1 ||
    spec.bindings.length > 16
  )
    throw new Error("invalid_motion_controls");

  const keys = new Set<string>();
  for (const binding of spec.bindings) {
    const target = layout.layers.find(({ id }) => id === binding.target);
    const key = `${binding.target}/${binding.channel}`;
    if (
      !closed(binding, ["target", "channel", "input", "gain"]) ||
      (binding.target === "camera"
        ? !["x", "y"].includes(binding.channel)
        : !target || target.locked) ||
      !["x", "y", "scale", "opacity"].includes(binding.channel) ||
      !["displacement", "velocity", "energy"].includes(binding.input) ||
      !Number.isFinite(binding.gain) ||
      Math.abs(binding.gain) > 1 ||
      keys.has(key)
    )
      throw new Error("invalid_motion_binding");
    keys.add(key);
  }

  const prepared = prepareMotion(spec.trace, story.frames, story.rate);
  const at = (frame: number) => motionAt(prepared.replay, frame, prepared.rate);
  if (story.loop) {
    const origin = at(0),
      last = at(story.frames);
    const next = prepared.replay.samples[1];
    const prior = prepared.replay.samples[last.tick - 1];
    if (last.remainder !== 0 || !next || !prior)
      throw new Error("motion_loop_requires_tick_boundary");
    const near = motionAt(prepared.replay, 1, { numerator: 120, denominator: 1 });
    const tail = motionAt(prepared.replay, last.tick - 1, { numerator: 120, denominator: 1 });
    for (const { input, gain } of spec.bindings) {
      if (
        gain !== 0 &&
        (Math.abs(origin[input] - last[input]) > 1e-8 ||
          Math.abs(near[input] - origin[input] - (last[input] - tail[input])) > 1e-8)
      )
        throw new Error("motion_loop_discontinuity");
    }
  }

  return {
    project: spec,
    digest: structuredDigest("art-video/v1/motion-controls", spec),
    at,
  };
}

export function renderView(
  scene: ReturnType<typeof sampleStory>,
  controls: ReturnType<typeof prepareControls> | null,
  story: Storyboard,
): View {
  if (controls !== null) {
    const observed = controls.at(scene.frame);
    if (!observed.available) throw new Error("motion_context_unavailable");
    for (const { target, channel, input, gain } of controls.project.bindings) {
      const amount = observed[input] * gain;
      if (target === "camera") {
        if (channel === "x" || channel === "y") scene.camera[channel] += amount;
      } else {
        const pose = scene.subjects.get(target);
        if (!pose) throw new Error("invalid_motion_binding");
        pose[channel] += amount;
        if (pose.scale < 0.1 || pose.scale > 4 || pose.opacity < 0 || pose.opacity > 1)
          throw new Error("motion_pose_out_of_range");
      }
    }
    checkProjectedSubjects(story.subjects, scene);
  }
  return {
    camera: scene.camera,
    poses: new Map(
      [...scene.subjects].map(([id, pose]) => [
        id,
        { ...pose, opacity: pose.opacity * pose.light },
      ]),
    ),
  };
}
