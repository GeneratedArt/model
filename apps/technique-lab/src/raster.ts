import { sha256, structuredDigest } from "../../../packages/contracts/src/index.ts";
import {
  graphDigest,
  prepareRights,
  type RightsGraph,
} from "../../../governance/rights/src/index.ts";

export interface RasterReference {
  readonly subject: string;
  readonly width: number;
  readonly height: number;
  /** Digest of straight-alpha, row-major RGBA8 bytes supplied by the approved decoder. */
  readonly pixels: string;
}

export interface RasterEvidence {
  readonly reference: RasterReference;
  /** Called once and only after the referenced decoded asset has image-study rights. */
  read(): Uint8Array;
}

const FORMAT = "rgba8-straight" as const;

export function rasterReferenceDigest(reference: RasterReference) {
  const { subject, width, height, pixels } = reference;
  if (
    typeof subject !== "string" ||
    !/^[a-z0-9][a-z0-9-]{0,79}$/u.test(subject) ||
    ![width, height].every((size) => Number.isSafeInteger(size) && size >= 8 && size <= 128) ||
    typeof pixels !== "string" ||
    !/^sha256:[0-9a-f]{64}$/u.test(pixels)
  )
    throw new Error("invalid_raster_reference");
  return structuredDigest("technique-raster/1", [subject, FORMAT, width, height, pixels]);
}

function sparseIslands(bytes: Uint8Array, width: number, height: number) {
  const size = width * height;
  const seen = new Uint8Array(size);
  const alphaAt = (pixel: number) => bytes[4 * pixel + 3] ?? 0;
  const centres: [number, number][] = [];
  let occupied = 0;
  let largest = 0;
  for (let pixel = 0; pixel < size; pixel++) {
    if (seen[pixel] || alphaAt(pixel) < 192) continue;
    const queue = [pixel];
    let x = 0,
      y = 0;
    seen[pixel] = 1;
    for (const current of queue) {
      const column = current % width;
      const row = Math.floor(current / width);
      x += column;
      y += row;
      for (const neighbor of [
        column === 0 ? -1 : current - 1,
        column === width - 1 ? -1 : current + 1,
        current - width,
        current + width,
      ]) {
        if (neighbor < 0 || neighbor >= size || seen[neighbor] || alphaAt(neighbor) < 192) continue;
        seen[neighbor] = 1;
        queue.push(neighbor);
      }
    }
    occupied += queue.length;
    largest = Math.max(queue.length, largest);
    centres.push([x / queue.length / width, y / queue.length / height]);
    if (centres.length > 32) return false;
  }
  return (
    centres.length >= 4 &&
    occupied <= size / 5 &&
    largest <= size / 24 &&
    centres.every(([x, y], i) =>
      centres.slice(i + 1).every(([ax, ay]) => Math.hypot(ax - x, ay - y) >= 0.06),
    )
  );
}

/** The pixel test describes visible evidence, without asserting a renderer or a root cause. */
export function inspectRaster(evidence: RasterEvidence, graph: RightsGraph, at: string) {
  const reference = { ...evidence.reference };
  const id = rasterReferenceDigest(reference);
  const before = graphDigest(graph);
  const gate = prepareRights(graph);
  if (
    !graph.nodes.some(
      (node) => node.id === reference.subject && node.kind === "asset" && node.digest === id,
    ) ||
    gate.decide({ subject: reference.subject, purpose: "image-study", at }).outcome !== "eligible"
  )
    return null;
  let bytes: Uint8Array;
  try {
    const raw = evidence.read();
    if (!(raw instanceof Uint8Array) || raw.byteLength !== reference.width * reference.height * 4)
      return null;
    bytes = new Uint8Array(raw);
  } catch {
    return null;
  }
  if (graphDigest(graph) !== before || sha256(bytes) !== reference.pixels) return null;
  let nonZero = 0;
  let partial = 0;
  for (let offset = 3; offset < bytes.length; offset += 4) {
    const alpha = bytes[offset] ?? 0;
    if (alpha > 0) nonZero++;
    if (alpha > 0 && alpha < 255) partial++;
  }
  const observation =
    nonZero === 0
      ? "fully-transparent"
      : sparseIslands(bytes, reference.width, reference.height)
        ? "separated-islands"
        : partial >= reference.width && partial < nonZero
          ? "mixed-opacity"
          : "no-supported-cue";
  return {
    digest: id,
    format: FORMAT,
    confidence: "pixel-observation" as const,
    observation,
  } as const;
}
