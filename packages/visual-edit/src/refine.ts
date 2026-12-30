import { applyEdit, type Edit } from "../../visual-program/src/edit.ts";
import {
  inspectProgram,
  programDigest,
  type VisualProgram,
} from "../../visual-program/src/program.ts";
import { rasterDigest } from "../../artwork-manifest/src/digests.ts";
import { stream } from "../../visual-program/src/kernel.mjs";
import { rasterReference } from "../../visual-program/src/reference.ts";

export interface Region {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

export interface EditRequest {
  readonly base: string;
  readonly frame: number;
  readonly region: Region;
  readonly lockedRegion: Region | null;
  readonly minimumGainPixels: number;
  readonly outsideTolerancePixels: number;
  readonly candidateLimit: number;
}

function inside(x: number, y: number, region: Region): boolean {
  return region.left <= x && x < region.right && region.top <= y && y < region.bottom;
}

function regionValid(region: Region, width: number, height: number) {
  return (
    Object.values(region).every(Number.isSafeInteger) &&
    region.left >= 0 &&
    region.top >= 0 &&
    region.left < region.right &&
    region.top < region.bottom &&
    region.right <= width &&
    region.bottom <= height
  );
}

function pixels(
  program: VisualProgram,
  before: Uint8Array,
  after: Uint8Array,
  request: EditRequest,
) {
  const bg = Number.parseInt(program.background.slice(1), 16);
  const background = [bg >>> 16, (bg >>> 8) & 255, bg & 255];
  let gain = 0,
    changedOutside = 0,
    locked = 0;
  let left = program.width,
    top = program.height,
    right = 0,
    bottom = 0;
  for (let i = 0; i < before.length; i += 4) {
    const changed = [0, 1, 2, 3].some((channel) => before[i + channel] !== after[i + channel]);
    if (!changed) continue;
    const x = (i / 4) % program.width,
      y = Math.floor(i / 4 / program.width);
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x + 1);
    bottom = Math.max(bottom, y + 1);
    if (request.lockedRegion !== null && inside(x, y, request.lockedRegion)) locked++;
    if (inside(x, y, request.region)) {
      const wasGround = background.every((value, j) => value === before[i + j]);
      const nowGround = background.every((value, j) => value === after[i + j]);
      gain += Number(nowGround) - Number(wasGround);
    } else changedOutside++;
  }
  return {
    gain,
    changedOutside,
    locked,
    overlay: right === 0 ? null : { left, top, right, bottom },
  };
}

/** Bounded, parameter-only variants ranked by added negative space, never by aesthetic quality. */
export function refineSpace(input: VisualProgram, request: EditRequest) {
  const { program, estimate } = inspectProgram(input);
  const base = programDigest(program);
  if (base !== request.base) throw new Error("stale_edit");
  if (
    !regionValid(request.region, program.width, program.height) ||
    (request.lockedRegion !== null &&
      !regionValid(request.lockedRegion, program.width, program.height)) ||
    !Number.isSafeInteger(request.candidateLimit) ||
    request.candidateLimit < 1 ||
    request.candidateLimit > 16 ||
    !Number.isSafeInteger(request.minimumGainPixels) ||
    request.minimumGainPixels < 1 ||
    !Number.isSafeInteger(request.outsideTolerancePixels) ||
    request.outsideTolerancePixels < 0 ||
    estimate.work * request.candidateLimit > 1_000_000
  )
    throw new Error("invalid_edit_request");
  const baseline = rasterReference(program, request.frame).rgba;
  const variants = [];
  const seen = new Set<string>();
  let attempted = 0;
  let failed = 0;
  const unlocked = program.controls.filter((control) => !control.locked);
  function tryEdit(control: (typeof unlocked)[number], to: number) {
    if (to === control.value) return null;
    const edit: Edit = { base, changes: [{ control: control.name, from: control.value, to }] };
    try {
      const updated = applyEdit(program, edit);
      const raster = rasterReference(updated.program, request.frame).rgba;
      const measured = pixels(program, baseline, raster, request);
      if (
        measured.locked > 0 ||
        measured.gain < request.minimumGainPixels ||
        measured.changedOutside > request.outsideTolerancePixels
      )
        return null;
      return {
        ...updated,
        edit,
        measured,
        rasterDigest: rasterDigest(program.width, program.height, raster),
      };
    } catch {
      return null;
    }
  }

  // Try both endpoints round-robin so one control cannot consume the entire budget.
  for (const bound of ["minimum", "maximum"] as const) {
    for (const control of unlocked) {
      if (attempted >= request.candidateLimit) break;
      const to = control[bound];
      if (to === control.value) continue;
      attempted++;
      const result = tryEdit(control, to);
      if (!result || seen.has(result.rasterDigest)) {
        failed++;
        continue;
      }
      seen.add(result.rasterDigest);
      variants.push(result);
    }
  }

  const random = stream(program.seed, "visual-edit-baseline");
  let randomFeasible = 0;
  let randomBest = 0;
  for (let index = 0; index < attempted; index++) {
    const control = unlocked[Math.floor(random() * unlocked.length)];
    if (!control) break;
    const raw = control.minimum + random() * (control.maximum - control.minimum);
    const to = ["count", "step", "index"].includes(control.unit) ? Math.round(raw) : raw;
    const result = tryEdit(control, to);
    if (!result) continue;
    randomFeasible++;
    randomBest = Math.max(randomBest, result.measured.gain);
  }
  variants.sort(
    (a, b) =>
      a.measured.changedOutside - b.measured.changedOutside || b.measured.gain - a.measured.gain,
  );
  return {
    evidenceClass: "synthetic" as const,
    attempted,
    failed,
    stop: variants.length ? ("completed" as const) : ("no_feasible_edit" as const),
    variants: variants.slice(0, 4),
    baseline: {
      zeroEditGainPixels: 0,
      randomAttempts: attempted,
      randomFeasible,
      randomBestGainPixels: randomBest,
    },
  };
}
