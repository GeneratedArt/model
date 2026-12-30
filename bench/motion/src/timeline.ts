import { structuredDigest } from "../../../packages/contracts/src/index.ts";
import { mulberry32 } from "../../p5/src/streams.ts";

type Contact = "down" | "move" | "up" | "cancel";
type Event = (
  | {
      readonly kind: "pointer" | "touch";
      readonly phase: Contact;
      readonly id: number;
      readonly x: number;
      readonly y: number;
    }
  | { readonly kind: "key"; readonly key: "Left" | "Right" | "Reset"; readonly down: boolean }
  | { readonly kind: "midi" | "envelope"; readonly value: number }
  | { readonly kind: "resize"; readonly width: number; readonly height: number }
  | { readonly kind: "context"; readonly state: "lost" | "restored" }
) & { readonly tick: number; readonly order: number };
export interface Timeline {
  readonly version: 1;
  readonly ticks: number;
  readonly tickRate: 120;
  readonly seed: number;
  readonly initialViewport: readonly [number, number];
  readonly events: readonly Event[];
}
const int = (n: number, a: number, b: number) => Number.isSafeInteger(n) && n >= a && n <= b;
const dim = (w: number, h: number) => int(w, 16, 2048) && int(h, 16, 2048) && w * h <= 1_048_576;
export function validateTimeline(trace: Timeline) {
  if (
    (trace.version as unknown) !== 1 ||
    (trace.tickRate as unknown) !== 120 ||
    !int(trace.ticks, 1, 3600) ||
    !int(trace.seed, 0, 0xffffffff) ||
    !dim(...trace.initialViewport) ||
    trace.events.length > 4096
  )
    throw new Error("invalid_motion_timeline");
  const contacts = new Set<string>(),
    keys = new Set<string>();
  let last = -1,
    lost = false;
  for (const [index, e] of trace.events.entries()) {
    if (!int(e.tick, 0, trace.ticks) || e.tick < last || e.order !== index)
      throw new Error("unordered_input");
    last = e.tick;
    switch (e.kind) {
      case "touch":
      case "pointer": {
        if (
          !int(e.id, 0, 15) ||
          ![e.x, e.y].every((v) => int(v, 0, 65535)) ||
          !["down", "move", "up", "cancel"].includes(e.phase)
        )
          throw new Error("invalid_contact");
        const key = `${e.kind}/${e.id}`;
        if (e.phase === "down") {
          if (contacts.has(key)) throw new Error("duplicate_contact");
          contacts.add(key);
        } else if (!contacts.has(key)) throw new Error("orphan_contact");
        if (e.phase === "up" || e.phase === "cancel") contacts.delete(key);
        break;
      }
      case "key":
        if (
          !["Left", "Right", "Reset"].includes(e.key) ||
          typeof e.down !== "boolean" ||
          keys.has(e.key) === e.down
        )
          throw new Error("invalid_key_transition");
        if (e.down) keys.add(e.key);
        else keys.delete(e.key);
        break;
      case "midi":
      case "envelope":
        if (!int(e.value, 0, e.kind === "midi" ? 127 : 65535)) throw new Error("invalid_control");
        break;
      case "resize":
        if (!dim(e.width, e.height)) throw new Error("viewport_budget");
        break;
      case "context":
        if (e.state === "lost" && !lost) lost = true;
        else if (e.state === "restored" && lost) lost = false;
        else throw new Error("invalid_context_transition");
        break;
      default:
        throw new Error("unknown_motion_event");
    }
  }
  if (contacts.size || keys.size || lost) throw new Error("input_release_missing");
  return structuredDigest("motion/v1/trace", trace);
}
interface State {
  readonly tick: number;
  readonly x: number;
  readonly velocity: number;
  readonly energy: number;
  readonly contacts: number;
  readonly viewport: readonly [number, number];
  readonly generation: number;
  readonly available: boolean;
  readonly inputCount: number;
}
export function simulate(trace: Timeline, signal?: AbortSignal) {
  const digest = validateTimeline(trace);
  const contacts = new Map<string, number>(),
    keys = new Set<string>();
  const randomness = mulberry32(trace.seed),
    randomGain = Math.floor(4 * randomness()) + 1;
  let viewport = trace.initialViewport,
    x = 32768,
    velocity = 0,
    energy = 0,
    generation = 0,
    available = true,
    next = 0,
    midi = 0,
    envelope = 0;
  const samples: State[] = [];
  for (let tick = 0; tick <= trace.ticks; tick++) {
    signal?.throwIfAborted();
    if (tick > 0) {
      const target =
        contacts.size === 0
          ? 32768
          : Math.round([...contacts.values()].reduce((a, b) => a + b, 0) / contacts.size);
      const nudge = Number(keys.has("Right")) - Number(keys.has("Left"));
      velocity = Math.trunc((velocity * 13) / 16) + Math.trunc((target - x) / 32) + nudge * 24;
      x = Math.max(0, Math.min(65535, x + velocity));
      energy = Math.min(
        65535,
        Math.trunc((energy * 7) / 8) + midi * randomGain + Math.trunc(envelope / 64),
      );
    }
    for (;;) {
      const event = trace.events[next];
      if (event === undefined || event.tick !== tick) break;
      next++;
      switch (event.kind) {
        case "pointer":
        case "touch": {
          const key = `${event.kind}/${event.id}`;
          if (event.phase === "cancel" || event.phase === "up") contacts.delete(key);
          else contacts.set(key, event.x);
          break;
        }
        case "key":
          if (event.down) {
            keys.add(event.key);
            if (event.key === "Reset") {
              x = 32768;
              velocity = 0;
              energy = 0;
            }
          } else keys.delete(event.key);
          break;
        case "midi":
          midi = event.value;
          break;
        case "envelope":
          envelope = event.value;
          break;
        case "resize":
          viewport = [event.width, event.height];
          break;
        case "context":
          available = event.state !== "lost";
          if (available) {
            generation++;
            energy = 0;
          }
          break;
      }
    }
    samples.push({
      tick,
      x,
      velocity,
      energy,
      contacts: contacts.size,
      viewport,
      generation,
      available,
      inputCount: next,
    });
  }
  return { digest, samples, clock: "integer-fixed-120hz", audio: null };
}
export function present(
  run: ReturnType<typeof simulate>,
  fps: 24 | 30 | 60,
  dropped: readonly number[] = [],
  reducedMotion = false,
) {
  if (![24, 30, 60].includes(fps) || dropped.length > 120 || dropped.some((n) => !int(n, 0, 1800)))
    throw new Error("invalid_presentation");
  const skip = new Set(dropped),
    stride = 120 / fps;
  const frames = run.samples.flatMap((s) =>
    s.tick % stride === 0 && !skip.has(s.tick / stride) ? [s] : [],
  );
  return {
    trace: run.digest,
    fps,
    frames: reducedMotion ? frames.slice(0, 1) : frames,
    dropped: [...skip],
    mode: reducedMotion ? "static" : "fixed-tick",
  };
}
export function loopPose(tick: number, period: number) {
  if (!int(period, 8, 3600) || !int(tick, 0, 360000)) throw new Error("invalid_loop_clock");
  const w = (Math.PI * 2) / period,
    a = (tick % period) * w;
  return { x: Math.cos(a), y: Math.sin(a), vx: -Math.sin(a) * w, vy: Math.cos(a) * w };
}
export function compareLoop(first: ReturnType<typeof loopPose>, last: ReturnType<typeof loopPose>) {
  const position = Math.hypot(first.x - last.x, first.y - last.y),
    velocity = Math.hypot(first.vx - last.vx, first.vy - last.vy);
  return { position, velocity, passes: position <= 1e-8 && velocity <= 1e-8 };
}
