import type { Composition, Layer } from "../../concept-images/src/composition.ts";
import {
  compileStoryboard,
  type Rate,
  type Storyboard,
} from "../../../packages/art-storyboard/src/timeline.ts";
import { asVideoSource } from "../src/source.ts";

export function movingClip(rate: Rate) {
  const subject: Layer = {
    id: "kite",
    subject: "kite",
    bounds: [0.1, 0.385, 0.22, 0.21],
    ink: "green",
    z: 1,
    opacity: 1,
    locked: false,
    mask: null,
    edge: "crisp",
    depth: 0,
    shape: { kind: "ellipse" },
  };
  const layout: Composition = {
    version: 1,
    approvedBrief: "sha256:" + "7".repeat(64),
    seed: 183,
    width: 96,
    height: 64,
    palette: { ground: "#122233", green: "#84e9bc" },
    excluded: ["#ff0000"],
    background: "ground",
    layers: [subject],
    clear: [],
    relations: [],
    counts: { kite: 1 },
  };
  const story: Storyboard = {
    version: 1,
    approvedBrief: layout.approvedBrief,
    rate,
    frames: 48,
    loop: false,
    subjects: [{ id: subject.id, box: subject.bounds, keepInFrame: true }],
    shots: [
      {
        id: "crossing",
        start: 0,
        end: 48,
        transition: "continuous",
        lens: "orthographic",
        caption: "Kite crosses the ground",
        origin: "artist-approved",
      },
    ],
    actions: [
      {
        id: "cross",
        target: subject.id,
        channel: "x",
        length: 47,
        start: { kind: "at", frame: 0 },
        from: 0,
        to: 0.58,
        easing: "linear",
        origin: "explicit",
      },
    ],
    cues: [{ id: "midpoint", frame: 24, origin: "explicit" }],
  };
  return { layout, story, source: asVideoSource(layout, compileStoryboard(story)) };
}
