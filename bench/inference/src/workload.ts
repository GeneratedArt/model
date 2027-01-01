import { crc32, deflateSync } from "node:zlib";
import type { GatewayResult, OperationInput, Route, ToolDefinition } from "@generatedart/gateway";

export interface BenchTask {
  readonly input: OperationInput;
  /** Independent of the model. True only if the answer is exactly right. */
  readonly accept: (result: GatewayResult) => boolean;
  readonly structuredOutputValid?: (result: GatewayResult) => boolean;
}

export const LOOKUP_TOOL: ToolDefinition = {
  name: "lookup_symbol",
  description: "Look up one symbol by its exact name and line.",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["name", "line"],
    properties: {
      name: { type: "string", pattern: "^sym_[a-z]{6}$" },
      line: { type: "integer", minimum: 1 },
    },
  },
};

/** mulberry32: small, seedable and identical on every platform. */
export function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const lookupQuestion = (name: string) =>
  `\nCall lookup_symbol with the name and line number of ${name} in the listing above.`;

/**
 * A needle-in-a-listing task of a chosen size with one exact answer. The random part comes
 * first, so a runtime cannot reuse a cached prefix from another request.
 */
function lookupListing(seed: number, promptBytes: number) {
  const random = seeded(seed);
  const symbol = () =>
    `sym_${Array.from({ length: 6 }, () => String.fromCharCode(97 + Math.floor(random() * 26))).join("")}`;
  const lines = [`Listing ${symbol()}`];
  let size = Buffer.byteLength((lines[0] ?? "") + lookupQuestion("sym_aaaaaa"));
  const names: string[] = [];
  const seen = new Set<string>();
  while (size < promptBytes || names.length === 0) {
    const name = symbol();
    if (seen.has(name)) continue;
    seen.add(name);
    names.push(name);
    const line = `${names.length}: ${name}`;
    lines.push(line);
    size += line.length + 1;
  }
  const index = Math.floor(random() * names.length);
  const target = names[index] ?? "";
  return { listing: lines.join("\n"), target, line: index + 1 };
}

function lookupTask(seed: number, promptBytes: number): BenchTask {
  const { listing, target, line } = lookupListing(seed, promptBytes);
  return {
    input: {
      operation: "propose_tool",
      messages: [{ role: "user", content: listing + lookupQuestion(target) }],
      tools: [LOOKUP_TOOL.name],
    },
    accept: ({ output }) => {
      if (output.kind !== "text" || output.proposedCalls.length !== 1) return false;
      const [call] = output.proposedCalls;
      return (
        call?.name === LOOKUP_TOOL.name &&
        call.arguments["name"] === target &&
        call.arguments["line"] === line
      );
    },
  };
}

/** A closed JSON response for raw text runtimes. The model never gets a callable tool. */
export function structuredLookupTask(seed: number, promptBytes: number): BenchTask {
  const { listing, target, line } = lookupListing(seed, Math.max(0, promptBytes - 80));
  const answer = ({ output }: GatewayResult) => {
    if (
      output.kind !== "text" ||
      output.finish !== "stop" ||
      output.proposedCalls.length !== 0 ||
      Buffer.byteLength(output.text) > 160
    )
      return null;
    const text = output.text.replace(/^[\t\r\n ]+|[\t\r\n ]+$/gu, "");
    const forward =
      /^\{\s*"name"\s*:\s*"(sym_[a-z]{6})"\s*,\s*"line"\s*:\s*([1-9][0-9]*)\s*\}$/u.exec(text);
    const reverse =
      forward === null
        ? /^\{\s*"line"\s*:\s*([1-9][0-9]*)\s*,\s*"name"\s*:\s*"(sym_[a-z]{6})"\s*\}$/u.exec(text)
        : null;
    const name = forward?.[1] ?? reverse?.[2];
    const number = Number(forward?.[2] ?? reverse?.[1]);
    if (name === undefined || !Number.isSafeInteger(number)) return null;
    try {
      JSON.parse(text);
    } catch {
      return null;
    }
    return { name, line: number };
  };
  return {
    input: {
      operation: "generate",
      messages: [
        {
          role: "user",
          content: `${listing}\nFind ${target}. Return only a JSON object with its "name" string and "line" integer.`,
        },
      ],
    },
    structuredOutputValid: (result) => answer(result) !== null,
    accept: (result) => {
      const found = answer(result);
      return found?.name === target && found.line === line;
    },
  };
}

function chunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const frame = Buffer.alloc(8);
  frame.writeUInt32BE(data.length, 0);
  frame.writeUInt32BE(crc32(body), 4);
  return Buffer.concat([frame.subarray(0, 4), body, frame.subarray(4)]);
}

/** A black 256 by 256 greyscale PNG with white squares in the chosen cells of a 4 by 4 grid. */
export function squaresPng(cells: ReadonlySet<number>): Buffer {
  const size = 256;
  const pixels = Buffer.alloc((size + 1) * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const inside = x % 64 >= 16 && x % 64 < 48 && y % 64 >= 16 && y % 64 < 48;
      if (inside && cells.has((y >> 6) * 4 + (x >> 6))) pixels[y * (size + 1) + 1 + x] = 255;
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function countTask(seed: number): BenchTask {
  const random = seeded(seed);
  const count = 1 + Math.floor(random() * 9);
  const cells = new Set<number>();
  while (cells.size < count) cells.add(Math.floor(random() * 16));
  return {
    input: {
      operation: "inspect_image",
      messages: [
        { role: "user", content: "How many white squares are there? Reply with the number only." },
      ],
      images: [{ mediaType: "image/png", bytes: squaresPng(cells) }],
    },
    accept: ({ output }) => output.kind === "text" && output.text.trim() === String(count),
  };
}

/** Written for this harness. Queries avoid the key words of their matching passage. */
const PASSAGES: readonly (readonly [query: string, passage: string])[] = [
  [
    "make repeated runs look identical",
    "Initialise the pseudo-random generator with a fixed seed.",
  ],
  [
    "organic hills without visible tiling",
    "Sum several octaves of gradient noise at rising frequency.",
  ],
  ["jagged diagonal edges", "Enable multisampling or supersample and average neighbouring pixels."],
  [
    "memory keeps growing when switching scenes",
    "Dispose geometries, materials and textures on teardown.",
  ],
  ["evenly spread dots that never touch", "Poisson-disc sampling enforces a minimum distance."],
  ["colours look washed out on export", "Convert from linear light to sRGB exactly once."],
  ["drawing is blurry on dense screens", "Scale the canvas backing store by devicePixelRatio."],
  ["same art at any print size", "Emit vector paths instead of a raster image."],
];

/** One query against its passage and four others. Accepted when the match ranks first. */
function matchTask(seed: number, operation: "embed" | "rerank"): BenchTask {
  const random = seeded(seed);
  const pick = Math.floor(random() * PASSAGES.length);
  const [query, match] = PASSAGES[pick] ?? ["", ""];
  const others = PASSAGES.filter((_, i) => i !== pick)
    .map(([, passage]) => ({ passage, key: random() }))
    .sort((a, b) => a.key - b.key)
    .slice(0, 4)
    .map(({ passage }) => passage);
  const position = Math.floor(random() * 5);
  const documents = others.toSpliced(position, 0, match);
  const wins = (scores: readonly number[]) =>
    scores.length === documents.length &&
    scores.every(Number.isFinite) &&
    scores.every((score, i) => i === position || score < (scores[position] ?? -Infinity));
  const cosine = (a: readonly number[], b: readonly number[]) =>
    a.reduce((n, value, i) => n + value * (b[i] ?? 0), 0) / (Math.hypot(...a) * Math.hypot(...b));
  return {
    input:
      operation === "embed"
        ? { operation, inputs: [query, ...documents] }
        : { operation, query, documents },
    accept: ({ output }) => {
      if (output.kind === "scores") return wins(output.scores);
      if (output.kind !== "embeddings") return false;
      const [asked = [], ...vectors] = output.vectors;
      if (asked.length === 0 || vectors.some((vector) => vector.length !== asked.length))
        return false;
      return wins(vectors.map((vector) => cosine(asked, vector)));
    },
  };
}

/** The task for a route. Only the lookup task scales with the prompt size. */
export function makeTask(route: Route, seed: number, promptBytes: number): BenchTask {
  switch (route) {
    case "vision":
      return countTask(seed);
    case "embedding":
      return matchTask(seed, "embed");
    case "reranking":
      return matchTask(seed, "rerank");
    default:
      return lookupTask(seed, promptBytes);
  }
}

export const scalesWithContext = (route: Route): boolean =>
  !["vision", "embedding", "reranking"].includes(route);
