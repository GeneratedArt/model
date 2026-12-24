import type {
  ArtworkManifest,
  Environment,
  ReplayObservation,
} from "@generatedart/artwork-manifest";
import { compareRasters } from "@generatedart/artwork-manifest";
import type { BrowserLab, LabPage, Raster } from "@generatedart/bench-browser";
import { recipeAsRun } from "@generatedart/bench-browser";
import { structuredDigest } from "@generatedart/contracts";
import { runtimeScript } from "./runtime.ts";
import { traceDigest } from "./works.ts";
import type { TraceEvent } from "./works.ts";

export interface ReplayRequest {
  manifest: ArtworkManifest;
  files: ReadonlyMap<string, Uint8Array>;
  fonts?: string[];
  trace?: TraceEvent[] | null;
  invariants?: Record<string, (raster: Raster) => boolean>;
  /** Reference pixels by frame, needed to measure a bounded-visual work. */
  references?: ReadonlyMap<number, Raster>;
  /** Extra fresh viewings of frame 0, for works that are meant to vary. */
  variationSamples?: number;
}

/** What the page itself reported about its drawing surface and clocks. */
export interface PageFacts {
  p5: string | null;
  frameCount: number | null;
  pixelDensity: number | null;
  canvas: { width: number; height: number; colorSpace: string | null } | null;
  devicePixelRatio: number;
  innerWidth: number;
  innerHeight: number;
  fonts: { family: string; status: string }[];
}

export interface Replay {
  /** `failed` means the run itself is not usable evidence, whatever the pixels look like. */
  outcome: "completed" | "failed";
  reasons: string[];
  /** Frames where every pixel has one color. Legal, but repeats of it prove little. */
  uniformFrames: number[];
  facts: PageFacts;
  libraryStartup: { mathRandom: number; wallClock: number; ids: number };
  rasters: Map<number, Raster>;
  observation: ReplayObservation;
  logs: { errors: string[]; missing: string[] };
}

const FACTS = `(() => {
  const canvas = document.querySelector("canvas");
  const context = canvas && canvas.getContext("2d");
  const attributes = context && context.getContextAttributes && context.getContextAttributes();
  const lib = window.p5;
  return {
    p5: lib ? String(lib.VERSION || (lib.prototype && lib.prototype.VERSION) || "unknown") : null,
    frameCount: typeof window.frameCount === "number" ? window.frameCount : null,
    pixelDensity: typeof window.pixelDensity === "function" ? window.pixelDensity() : null,
    canvas: canvas ? { width: canvas.width, height: canvas.height,
      colorSpace: attributes ? attributes.colorSpace || null : null } : null,
    devicePixelRatio, innerWidth, innerHeight,
    fonts: [...document.fonts].map((f) => ({ family: f.family.replace(/^"|"$/g, ""), status: f.status })),
  };
})()`;

async function send(page: LabPage, event: TraceEvent): Promise<void> {
  const { mouse, keyboard } = page.page;
  if (event.type === "move") await mouse.move(event.x, event.y);
  else if ("key" in event) await keyboard[event.type === "keydown" ? "down" : "up"](event.key);
  else await mouse[event.type]();
  await page.page.evaluate("__lab.settle()");
}

/** What the page should have received, worked out from the trace alone. */
function expectedInput(trace: TraceEvent[]) {
  let at = { x: 0, y: 0 };
  return trace.map((e) => {
    if (e.type === "keydown" || e.type === "keyup") {
      return { type: e.type, key: e.key, trusted: true };
    }
    if (e.type === "move") at = { x: e.x, y: e.y };
    return { type: `mouse${e.type}`, ...at, trusted: true };
  });
}

function open(lab: BrowserLab, { manifest: m, files }: ReplayRequest): Promise<LabPage> {
  return lab.open({
    files,
    entrypoint: m.bundle.entrypoint,
    width: m.frame.width,
    height: m.frame.height,
    devicePixelRatio: m.frame.devicePixelRatio,
    framesPerSecond: m.frame.clock.framesPerSecond ?? 60,
    libraries: m.bundle.files.filter((f) => f.role === "library").map((f) => f.path),
    headScript: runtimeScript(m.seed.input ?? "", m.frame.width, m.frame.height),
  });
}

/**
 * Run a work once at the settings in its manifest and record what happened. Whether that
 * keeps the artist's promise is for `judgeReplay` to say.
 */
export async function replay(lab: BrowserLab, request: ReplayRequest): Promise<Replay> {
  const { manifest: m, trace = null, fonts = [], invariants = {}, references } = request;
  const promise = m.reproducibility;
  const environment: Environment = lab.environment(m.runtime.requires.graphicsApi);
  const page = await open(lab, request);
  try {
    const reasons: string[] = [];
    const facts = await page.page.evaluate<PageFacts>(FACTS);
    reasons.push(...missingFonts(facts, fonts));

    const rasters = new Map<number, Raster>();
    const frames: ReplayObservation["frames"] = [];
    const states: ReplayObservation["states"] = [];
    const wanted = [...new Set(m.frame.clock.captureFrames)].sort((a, b) => a - b);
    const captureUpTo = async (limit: number) => {
      while (wanted.length > 0 && (wanted[0] ?? 0) < limit) {
        const frame = wanted.shift() ?? 0;
        await page.toFrame(frame);
        const shot = await page.capture();
        rasters.set(frame, shot);
        const reference = references?.get(frame);
        frames.push({
          frame,
          rgbaDigest: shot.digest,
          changedPixelRatio:
            promise.class === "bounded-visual" && reference?.rgba.length === shot.rgba.length
              ? compareRasters(reference.rgba, shot.rgba, promise.maxChannelDelta).changedPixelRatio
              : null,
        });
      }
    };
    if (trace) await page.openInput();
    for (const [index, event] of (trace ?? []).entries()) {
      await captureUpTo(event.frame);
      await page.toFrame(event.frame);
      await send(page, event);
      const state = await page.page.evaluate<unknown>(
        "window.__state ? window.__state() : undefined",
      );
      if (state !== undefined) {
        states.push({ event: index, stateDigest: structuredDigest("bench-p5/state/v1", state) });
      }
    }
    await captureUpTo(Infinity);
    if (trace) {
      const received = await page.page.evaluate<unknown[]>("__bench.received");
      if (JSON.stringify(received) !== JSON.stringify(expectedInput(trace))) {
        reasons.push("trace_not_delivered");
      }
    }
    if (page.errors.length > 0) reasons.push("page_error");
    if (await page.contextLost()) reasons.push("context_lost");
    if (page.missing.length > 0) reasons.push("file_missing");

    const logs = { errors: [...page.errors], missing: [...page.missing] };
    const externalInputs = new Set([
      ...(await page.externalInputs()),
      ...(trace ? ["pointer"] : []),
    ]);
    const every = [...rasters.values()];
    let variation: ReplayObservation["variation"] = null;
    const samples = request.variationSamples ?? 0;
    if (samples > 0) {
      const seen = new Set<string>();
      for (let done = 0; done < samples; done += 4) {
        // A few at a time: enough to use the cores, few enough to leave some free.
        const batch = Array.from({ length: Math.min(4, samples - done) }, async () => {
          const again = await open(lab, request);
          try {
            const shot = await again.capture();
            const seen = await again.page.evaluate<PageFacts>(FACTS);
            // Every viewing is evidence, so trouble in any of them counts.
            reasons.push(...missingFonts(seen, fonts));
            if (again.errors.length > 0) reasons.push("page_error");
            if (await again.contextLost()) reasons.push("context_lost");
            if (again.missing.length > 0) reasons.push("file_missing");
            for (const input of await again.externalInputs()) externalInputs.add(input);
            logs.errors.push(...again.errors);
            logs.missing.push(...again.missing);
            return shot;
          } finally {
            await again.close();
          }
        });
        for (const shot of await Promise.all(batch)) {
          seen.add(shot.digest);
          every.push(shot);
        }
      }
      variation = { samples, distinct: seen.size };
    }

    return {
      outcome: reasons.length > 0 ? "failed" : "completed",
      reasons: [...new Set(reasons)],
      uniformFrames: [...rasters].filter(([, r]) => isUniform(r)).map(([frame]) => frame),
      facts,
      libraryStartup: await page.libraryStartup(),
      rasters,
      observation: {
        recipeDigest: recipeAsRun(m, request.files),
        environment,
        externalInputs: [...externalInputs],
        frames,
        traceDigest: trace ? traceDigest(trace) : null,
        states,
        invariants: Object.entries(invariants).map(([id, check]) => ({
          id,
          held: every.length > 0 && every.every(check),
        })),
        variation,
      },
      logs,
    };
  } finally {
    await page.close();
  }
}

/** `document.fonts.check` is true for a family nobody declared, so look at the faces. */
const missingFonts = (facts: PageFacts, fonts: string[]): string[] =>
  fonts.every((name) => facts.fonts.some((f) => f.family === name && f.status === "loaded"))
    ? []
    : ["font_missing"];

function isUniform({ rgba }: Raster): boolean {
  for (let i = 4; i < rgba.length; i++) if (rgba[i] !== rgba[i - 4]) return false;
  return true;
}
