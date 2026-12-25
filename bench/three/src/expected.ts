/**
 * What each scene should show, restated here and computed without Three.js. The numbers
 * repeat those in fixtures/scenes on purpose: sharing them would hide a mistake.
 */
import { decodeSrgb, fromHex, matte, toneMap, toScreen } from "./color.ts";
import type { Rgb, ToneMapping } from "./color.ts";
import {
  compose,
  euler,
  identity,
  multiply,
  orthographic,
  perspective,
  rotation,
  toPixel,
  view,
} from "./transform.ts";
import type { Mat4, Vec3 } from "./transform.ts";

export interface Landmark {
  name: string;
  color: Rgb;
  x: number;
  y: number;
}

export interface ExpectedPose {
  world: Record<string, Mat4>;
  projection: Mat4;
  worldToCamera: Mat4;
  landmarks: Landmark[];
}

const AXIS_ENDS: Vec3[] = [
  [0, 0, 0],
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
];
const bytes = (hex: number): Rgb => [(hex >> 16) & 255, (hex >> 8) & 255, hex & 255];

function pose(
  world: Record<string, Mat4>,
  marks: Record<string, { at: Vec3; color: number }[]>,
  projection: Mat4,
  worldToCamera: Mat4,
  width: number,
  height: number,
): ExpectedPose {
  const clip = multiply(projection, worldToCamera);
  const landmarks = Object.entries(marks).flatMap(([node, list]) =>
    list.map(({ at, color }, i) => {
      const p = toPixel(multiply(clip, world[node] ?? identity), at, width, height);
      if (!p) throw new RangeError("a landmark is behind the camera");
      return { name: `${node}-mark-${i}`, color: bytes(color), ...p };
    }),
  );
  return { world, projection, worldToCamera, landmarks };
}

export function transformsPose(width: number, height: number): ExpectedPose {
  const arm = compose([0.4, -0.2, -1], euler([0.3, 0.5, -0.2], "XYZ"), [1.2, 0.8, 1]);
  const hand = multiply(
    arm,
    compose([0.9, 1.2, 0.6], euler([-0.4, 0.2, 0.7], "ZYX"), [0.5, 0.9, 1.5]),
  );
  const tip = multiply(
    hand,
    compose([0, 0.8, 0.6], rotation([1, 1, 0], (50 * Math.PI) / 180), [1, 1, 1]),
  );
  const marks = (...colors: number[]) =>
    colors.map((color, i) => ({ at: AXIS_ENDS[i] ?? [0, 0, 0], color }));
  return pose(
    { arm, hand, tip },
    {
      arm: marks(0xff0000, 0x00ff00, 0x0000ff, 0xffff00),
      hand: marks(0xff00ff, 0x00ffff, 0xff8000, 0x0080ff),
      tip: marks(0x80ff00, 0x8000ff, 0xffffff, 0xff0080),
    },
    perspective(50, width / height, 0.1, 50),
    view([2.2, 1.6, 4], [0.2, 0.2, -0.5]),
    width,
    height,
  );
}

export function motionPose(width: number, height: number, frame: number): ExpectedPose {
  const seconds = frame / 60;
  const along = seconds % 1;
  const bar = compose(
    [-1 + 2 * along, 0.5 * along, 0],
    rotation([0, 0, 1], (seconds * Math.PI) / 2),
    [1, 1, 1],
  );
  return pose(
    { bar },
    {
      bar: [
        { at: [0, 0, 0], color: 0xff0000 },
        { at: [0.6, 0, 0], color: 0x00ff00 },
      ],
    },
    orthographic(-2, 2, 1.5, -1.5, 0.1, 10),
    view([0, 0, 5], [0, 0, 0]),
    width,
    height,
  );
}

export const PAINTED: Rgb = [200, 100, 50];
export const MEASURED: Rgb = [128, 64, 32];

/** The nine squares from left to right, as 8-bit sRGB. */
export function swatchColors(
  how: ToneMapping = "none",
  exposure = 1,
): { name: string; color: Rgb }[] {
  const from = (c: Rgb, run: (v: number) => number): Rgb => [run(c[0]), run(c[1]), run(c[2])];
  const sun = Math.PI;
  const ambient = 0.1 * Math.PI;
  const bright: Rgb = [2, 1, 0.25];
  const toned: [string, Rgb][] = [
    ["srgb-hex", fromHex(0x3c8cc8)],
    ["linear-value", [0.5, 0.5, 0.5]],
    ["color-texture", from(PAINTED, (v) => decodeSrgb(v / 255))],
    ["data-texture", from(MEASURED, (v) => v / 255)],
    ["lit-white", matte([1, 1, 1], sun, 0.5, ambient)],
    ["lit-color", matte([0.8, 0.4, 0.2], sun, 0.5, ambient)],
    ["bright", bright],
  ];
  // Blending happens after encoding, on screen values, so half of white is half the number.
  const white = toScreen(toneMap([1, 1, 1], how, exposure));
  return [
    ...toned.map(([name, c]) => ({ name, color: toScreen(c, how, exposure) })),
    { name: "bright-untoned", color: toScreen(bright) },
    { name: "half-white", color: from(white, (v) => Math.round(v * 0.5)) },
  ];
}
