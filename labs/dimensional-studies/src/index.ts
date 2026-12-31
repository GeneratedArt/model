import { sha256 } from "../../../packages/contracts/src/index.ts";
import { evidenceDigest } from "../../../evaluation/protocol/src/evidence.ts";

export const STUDIES = [
  {
    id: "tesseract",
    title: "Rooms of a moving section",
    structure: "tesseract section",
    lock: "section-coordinate",
    fault: "projected-cube",
    sound: false,
  },
  {
    id: "quaternion",
    title: "Inclined terraces",
    structure: "quaternion terrain",
    lock: "terrain-grid",
    fault: "non-unit-rotation",
    sound: false,
  },
  {
    id: "hopf",
    title: "Linked silk",
    structure: "stereographic Hopf ribbons",
    lock: "fibre-count",
    fault: "lost-fibre",
    sound: false,
  },
  {
    id: "mosaic",
    title: "Vestibule of five winds",
    structure: "fivefold quasicrystal mosaic",
    lock: "five-direction-basis",
    fault: "periodic-replacement",
    sound: false,
  },
  {
    id: "walk",
    title: "Interrupted passage",
    structure: "discrete interference walk",
    lock: "probability-normalization",
    fault: "incoherent-probabilities",
    sound: true,
  },
  {
    id: "ink",
    title: "Resonant tide",
    structure: "standing-wave ink field",
    lock: "grid-sampling",
    fault: "clock-offset",
    sound: true,
  },
] as const;
export type Study = (typeof STUDIES)[number]["id"];
type Point = readonly [x: number, y: number, intensity: number];

const TAU = 2 * Math.PI;
const SIZE = 64;
const RATE = 12;
const FRAMES = 24;
const SAMPLE_RATE = 24000;
const DIMENSION = [-1, 1] as const;
const VERTICES = DIMENSION.flatMap((x) =>
  DIMENSION.flatMap((y) => DIMENSION.flatMap((z) => DIMENSION.map((w) => [x, y, z, w] as const))),
);
const EDGES = VERTICES.flatMap((left, i) =>
  VERTICES.slice(i + 1)
    .filter((right) => left.filter((value, axis) => value !== right[axis]).length === 1)
    .map((right) => [left, right] as const),
);

function section(phase: number): Point[] {
  const angle = 0.6 * Math.sin(phase);
  const rotate = ([x, y, z, w]: (typeof VERTICES)[number]) =>
    [
      x * Math.cos(angle) - w * Math.sin(angle),
      y,
      z,
      x * Math.sin(angle) + w * Math.cos(angle),
    ] as const;
  const points: Point[] = [];
  for (const [left, right] of EDGES) {
    const [x, y, z, w] = rotate(left);
    const [a, b, c, d] = rotate(right);
    if (w < 0 === d < 0) continue;
    const t = -w / (d - w);
    const depth = z + (c - z) * t;
    points.push([
      (x + (a - x) * t + 0.26 * depth) / 2,
      (y + (b - y) * t - 0.2 * depth) / 2,
      depth > 0 ? 1 : 0.45,
    ]);
  }
  return points;
}

const grid = Array.from(
  { length: 15 * 15 },
  (_, i) => [((i % 15) - 7) / 8, (Math.floor(i / 15) - 7) / 8] as const,
);
function terrain(phase: number): Point[] {
  // A unit quaternion about the horizontal axis, applied to each height sample.
  const half = 0.34 + 0.08 * Math.sin(phase),
    q = Math.sin(half),
    w = Math.cos(half);
  return grid.map(([x, y]) => {
    const z = 0.25 * Math.sin(4 * x + phase) * Math.cos(4 * y);
    const tiltedY = y + 2 * q * (-w * z - q * y);
    return [x * 0.8, tiltedY * 0.8, 0.5 + z];
  });
}
function fibres(phase: number): Point[] {
  return [0, TAU / 3, (2 * TAU) / 3].flatMap((shift) =>
    Array.from({ length: 60 }, (_, i): Point => {
      const t = (i / 60) * TAU + phase,
        a = 0.66;
      const den = 1 - a * Math.sin(t + shift);
      const real = Math.sqrt(1 - a * a);
      const x = ((real * Math.cos(t)) / den + (0.35 * a * Math.cos(t + shift)) / den) / 2.4;
      const y = (real * Math.sin(t)) / den / 2.4;
      const orbit = 0.26 * Math.sin(phase);
      return [
        x * Math.cos(orbit) - y * Math.sin(orbit),
        x * Math.sin(orbit) + y * Math.cos(orbit),
        0.4 + (shift / TAU) * 0.6,
      ];
    }),
  );
}
function mosaic(phase: number): Point[] {
  return grid.map(([x, y]) => {
    let wave = 0;
    for (let i = 0; i < 5; i++) {
      const direction = (TAU * i) / 5;
      wave += Math.cos(11 * (x * Math.cos(direction) + y * Math.sin(direction)) + phase);
    }
    return [x, y, Math.ceil((wave + 5) * 0.5) / 5];
  });
}
function walk(phase: number): Point[] {
  let amplitudes = new Map<number, [number, number]>([[0, [1, 0]]]);
  const points: Point[] = [];
  for (let time = 0; time <= 10; time++) {
    const next = new Map<number, [number, number]>();
    for (const [x, [left, right]] of amplitudes) {
      points.push([x / 11, 0.8 - time * 0.16, Math.min(1, (left * left + right * right) * 1.8)]);
      const low = next.get(x - 1) ?? [0, 0];
      const high = next.get(x + 1) ?? [0, 0];
      low[0] += (left + right) * Math.SQRT1_2;
      high[1] += (left - right) * Math.SQRT1_2 * (Math.cos(phase) < 0 && x === 0 ? -1 : 1);
      next.set(x - 1, low);
      next.set(x + 1, high);
    }
    amplitudes = next;
  }
  return points;
}
const ink = (phase: number): Point[] =>
  grid.map(([x, y]) => [
    x,
    y,
    0.15 +
      (0.85 *
        Math.abs(
          Math.sin(7 * x) * Math.cos(5 * y) * Math.cos(phase) +
            Math.sin(7 * y) * Math.cos(5 * x) * Math.sin(phase),
        )) /
        Math.SQRT2,
  ]);

const recipes = {
  tesseract: section,
  quaternion: terrain,
  hopf: fibres,
  mosaic,
  walk,
  ink,
} as const;
const position = (coordinate: number) => Math.round(((coordinate + 1) * (SIZE - 1)) / 2);

function image(points: readonly Point[]) {
  const pixels = Buffer.alloc(SIZE * SIZE);
  for (const [x, y, intensity] of points) {
    const left = position(x),
      top = position(y);
    if (left < 0 || left >= SIZE || top < 0 || top >= SIZE) continue;
    const at = top * SIZE + left;
    pixels[at] = Math.max(pixels[at] ?? 0, Math.round(Math.max(0, Math.min(1, intensity)) * 255));
  }
  return pixels;
}

function sound(rate: number, seed: number) {
  const size = (SAMPLE_RATE * FRAMES) / RATE;
  const pcm = Buffer.alloc(size * 2);
  // A quiet test burst begins at every measured frame boundary, with an original sine carrier.
  const samplesPerFrame = SAMPLE_RATE / RATE;
  for (let i = 0; i < size; i++) {
    const within = i % samplesPerFrame;
    if (within >= 120) continue;
    const envelope = 1 - within / 120;
    const f = (160 + (seed % 16)) * rate;
    pcm.writeInt16LE(
      Math.round(1800 * envelope * Math.cos((TAU * f * within) / SAMPLE_RATE)),
      i * 2,
    );
  }
  return pcm;
}

export function renderStudy(id: Study, seed: number, motion: 1 | 2 = 1) {
  if (
    !Object.hasOwn(recipes, id) ||
    !Number.isSafeInteger(seed) ||
    seed < 0 ||
    seed > 65535 ||
    ![1, 2].includes(motion)
  )
    throw new Error("invalid-study-controls");
  const study = STUDIES.find((entry) => entry.id === id);
  if (!study) throw new Error("study-missing");
  const phaseAt = (frame: number) => TAU * ((frame / FRAMES) * motion + (seed % 43) / 43);
  const create = recipes[id];
  const frames = Array.from({ length: FRAMES }, (_, frame) => image(create(phaseAt(frame))));
  const initial = create(phaseAt(0));
  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">',
    '<rect width="64" height="64" fill="#152636"/>',
    ...initial.map(
      ([x, y, light]) =>
        `<circle cx="${position(x)}" cy="${position(y)}" r="1" fill="#ade3f5" opacity="${Math.max(0, Math.min(1, light)).toFixed(3)}"/>`,
    ),
    "</svg>",
  ].join("\n");
  const pcm = study.sound ? sound(motion, seed) : null;
  const receipts = {
    schema: "generatedart.dimensions-fixture/v1",
    evidenceClass: "synthetic",
    id,
    seed,
    motion,
    lock: study.lock,
    width: SIZE,
    height: SIZE,
    frameRate: RATE,
    vectorDigest: sha256(svg),
    frames: frames.map((pixels) => sha256(pixels)),
    sampleRate: pcm ? SAMPLE_RATE : null,
    pcmDigest: pcm ? sha256(pcm) : null,
    markers: pcm ? frames.map((_, frame) => (frame * SAMPLE_RATE) / RATE) : [],
  } as const;
  return { study, svg, frames, pcm, receipt: { ...receipts, digest: evidenceDigest(receipts) } };
}

function frameShape(receipt: {
  frameRate: number;
  width: number;
  height: number;
  evidenceClass: string;
  schema: string;
}) {
  return (
    receipt.frameRate === RATE &&
    receipt.width === SIZE &&
    receipt.height === SIZE &&
    receipt.evidenceClass === "synthetic" &&
    receipt.schema === "generatedart.dimensions-fixture/v1"
  );
}

/** Recheck bytes and observe audio markers from PCM. Never use a receipt alone as render proof. */
export function verifyStudy(render: ReturnType<typeof renderStudy>) {
  const { receipt, frames, svg, pcm } = render;
  if (
    !frameShape(receipt) ||
    frames.length !== FRAMES ||
    receipt.frames.length !== FRAMES ||
    frames.some(
      (bytes, i) =>
        bytes.length !== SIZE * SIZE ||
        sha256(bytes) !== receipt.frames[i] ||
        !bytes.some((value) => value > 0),
    ) ||
    new Set(receipt.frames).size < 2 ||
    sha256(svg) !== receipt.vectorDigest ||
    !svg.includes("<circle ")
  )
    return false;
  const { digest, ...body } = receipt;
  if (evidenceDigest(body) !== digest) return false;
  if (pcm === null)
    return (
      !render.study.sound &&
      receipt.pcmDigest === null &&
      receipt.sampleRate === null &&
      receipt.markers.length === 0
    );
  if (
    !render.study.sound ||
    receipt.sampleRate !== SAMPLE_RATE ||
    sha256(pcm) !== receipt.pcmDigest ||
    pcm.length !== (FRAMES * SAMPLE_RATE * 2) / RATE ||
    receipt.markers.length !== FRAMES
  )
    return false;
  for (let frame = 0; frame < FRAMES; frame++) {
    const marker = (frame * SAMPLE_RATE) / RATE;
    if (
      receipt.markers[frame] !== marker ||
      pcm.readInt16LE(marker * 2) === 0 ||
      (marker > 0 && pcm.readInt16LE((marker - 1) * 2) !== 0)
    )
      return false;
  }
  return true;
}

export function contactSheet(seed: number) {
  const tiles = STUDIES.map(({ id, title }, i) => {
    const { svg } = renderStudy(id, seed);
    const relative = svg.split("\n").slice(1, -1).join("\n");
    return [
      `<g transform="translate(${(i % 3) * 112 + 18} ${Math.floor(i / 3) * 94 + 8})">`,
      relative,
      `<text x="0" y="78" fill="#ade3f5" font-size="7">${title}</text>`,
      "</g>",
    ].join("\n");
  });
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" width="336" height="188" viewBox="0 0 336 188">',
    '<rect width="336" height="188" fill="#152636"/>',
    ...tiles,
    "</svg>",
  ].join("\n");
}
