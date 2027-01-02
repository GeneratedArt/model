import { readFileSync } from "node:fs";
import { structuredDigest } from "../../../packages/contracts/src/index.ts";

export interface Workload {
  readonly version: 1;
  readonly seed: number;
  readonly count: number;
  readonly width: number;
  readonly height: number;
  readonly ticks: number;
  readonly fixedHz: 60;
}

export interface Particle {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly vx: number;
  readonly vy: number;
}
const SUBPIXELS = 256;
const bound = (x: number, min: number, max: number) =>
  Number.isSafeInteger(x) && x >= min && x <= max;

export function checkWorkload(w: Workload) {
  if (
    (w.version as unknown) !== 1 ||
    (w.fixedHz as unknown) !== 60 ||
    !bound(w.seed, 0, 0xffffffff) ||
    !bound(w.count, 1, 200_000) ||
    !bound(w.width, 16, 4096) ||
    !bound(w.height, 16, 4096) ||
    !bound(w.ticks, 1, 3600) ||
    w.ticks * w.count > 30_000_000
  ) {
    throw new Error("invalid_native_workload");
  }
}

export function initial(w: Workload): Particle[] {
  checkWorkload(w);
  let seed = w.seed;
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  return Array.from({ length: w.count }, (_, id) => ({
    id,
    x: next() % (w.width * SUBPIXELS),
    y: next() % (w.height * SUBPIXELS),
    vx: (next() % 513) - 256,
    vy: (next() % 513) - 256,
  }));
}

export interface Input {
  readonly tick: number;
  readonly xPixels: number;
  readonly yPixels: number;
}
function indexedEvents(w: Workload, events: readonly Input[]) {
  const eventByTick = new Map<number, Input>();
  for (const event of events) {
    if (
      !bound(event.tick, 0, w.ticks - 1) ||
      !bound(event.xPixels, 0, w.width - 1) ||
      !bound(event.yPixels, 0, w.height - 1) ||
      eventByTick.has(event.tick)
    ) {
      throw new Error("invalid_native_input");
    }
    eventByTick.set(event.tick, { ...event });
  }
  return eventByTick;
}

export function simulate(w: Workload, events: readonly Input[]) {
  const particles = initial(w);
  const eventByTick = indexedEvents(w, events);
  const spanX = w.width * SUBPIXELS;
  const spanY = w.height * SUBPIXELS;
  for (let tick = 0; tick < w.ticks; tick++) {
    const event = eventByTick.get(tick);
    for (const [i, p] of particles.entries()) {
      if (event !== undefined && i === 0) {
        particles[i] = { ...p, x: event.xPixels * SUBPIXELS, y: event.yPixels * SUBPIXELS };
      } else {
        particles[i] = { ...p, x: (p.x + p.vx + spanX) % spanX, y: (p.y + p.vy + spanY) % spanY };
      }
    }
  }
  return {
    particles,
    fixedHz: w.fixedHz,
    digest: structuredDigest("native-creative/v1/particles", particles),
  };
}

const CPP_KERNEL = readFileSync(new URL("./workload.hpp", import.meta.url), "utf8");

const RUST_KERNEL = readFileSync(new URL("./workload.rs", import.meta.url), "utf8");

const WGPU_POINTS = `
@group(0) @binding(0) var<storage, read> positions: array<vec2f>;

@vertex
fn vertex(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = positions[i];
  return vec4f(p.x * 2.0 - 1.0, 1.0 - p.y * 2.0, 0.0, 1.0);
}
@fragment
fn pixel() -> @location(0) vec4f {
  return vec4f(0.18, 0.62, 0.44, 1.0);
}
`;

export function nativeProjects(workload: Workload, events: readonly Input[] = []) {
  checkWorkload(workload);
  const replay = [...indexedEvents(workload, events).values()].sort((a, b) => a.tick - b.tick);
  const ofApp = `#include "ofMain.h"
#include "workload.hpp"
class FieldApp : public ofBaseApp {
    Workload state{${workload.width}, ${workload.height}, {}, ${workload.seed}u};
    std::uint32_t tick = 0;
    double accumulator = 0;
public:
    void setup() override { state.initialize(${workload.count}u); }
    void update() override {
        accumulator += ofGetLastFrameTime();
        unsigned steps = 0;
        while (accumulator >= 1.0 / 60.0 && steps++ < 4 && tick < ${workload.ticks}u) {
            switch (tick) {
${replay.map(({ tick, xPixels, yPixels }) => `                case ${tick}u: state.tick(true, ${xPixels}, ${yPixels}); break;\n`).join("")}                default: state.tick(false); break;
            }
            ++tick; accumulator -= 1.0 / 60.0;
        }
    }
    void draw() override {
        ofBackground(17, 24, 39); ofSetColor(118, 206, 166);
        const float sx = float(ofGetWidth()) / state.width, sy = float(ofGetHeight()) / state.height;
        for (const auto& p : state.particles) ofDrawCircle(p.x / 256.0f * sx, p.y / 256.0f * sy, 2.0f);
    }
    void exit() override { state.particles.clear(); }
};
int main() {
    ofSetupOpenGL(${workload.width}, ${workload.height}, OF_WINDOW);
    ofRunApp(new FieldApp());
}
`;
  const driver = `use std::mem::size_of;

/// Wgpu 27 fixture draw adapter. The caller owns a qualified device, point-list pipeline and target.
pub fn upload(
    device: &wgpu::Device, queue: &wgpu::Queue, layout: &wgpu::BindGroupLayout,
    state: &crate::workload::Workload,
) -> (wgpu::Buffer, wgpu::BindGroup, u32) {
    let uv = state.packed_uv();
    let data: Vec<u8> = uv.into_iter().flat_map(|value| value.to_le_bytes()).collect();
    let buffer = device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("portable positions"),
        size: data.len().max(2 * size_of::<f32>()) as u64,
        usage: wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    });
    if !data.is_empty() { queue.write_buffer(&buffer, 0, &data); }
    let bind = device.create_bind_group(&wgpu::BindGroupDescriptor {
        label: Some("portable positions binding"), layout,
        entries: &[wgpu::BindGroupEntry { binding: 0, resource: buffer.as_entire_binding() }],
    });
    (buffer, bind, state.particles.len() as u32)
}
pub fn draw<'a>(pass: &mut wgpu::RenderPass<'a>, binding: &'a wgpu::BindGroup, count: u32) {
    pass.set_bind_group(0, binding, &[]);
    pass.draw(0..count, 0..1);
}
`;
  const rustReplay = `use crate::workload::Workload;

pub const FIXED_HZ: u32 = 60;
pub const TICKS: u32 = ${workload.ticks};

/// The host advances one step per fixed tick and owns the graphics lifecycle.
pub fn start() -> Workload {
    let mut state = Workload {
        width: ${workload.width}, height: ${workload.height}, particles: Vec::new(), seed: ${workload.seed},
    };
    state.initialize(${workload.count});
    state
}

/// Replay the validated input sample for this tick. Returns false after the final tick.
pub fn step(state: &mut Workload, tick: u32) -> bool {
    if tick >= TICKS { return false; }
    let event = match tick {
${replay.map(({ tick, xPixels, yPixels }) => `        ${tick} => Some((${xPixels}, ${yPixels})),\n`).join("")}        _ => None,
    };
    state.tick(event);
    true
}
`;
  const digest = structuredDigest("native-creative/v1/workload", workload);
  return {
    workload,
    digest,
    replay,
    replayDigest: structuredDigest("native-creative/v1/replay", { workload: digest, replay }),
    evidence: { profile: "generated", built: null, executed: null, verified: null },
    cpp: { "workload.hpp": CPP_KERNEL, "main.cpp": ofApp, required: "openFrameworks 0.12.0" },
    rust: {
      "workload.rs": RUST_KERNEL,
      "replay.rs": rustReplay,
      "gpu.rs": driver,
      "points.wgsl": WGPU_POINTS,
      required: "wgpu 27.0.1; inject point-list pipeline, device and render target",
    },
    losses: {
      "wgpu-native": [
        "point_primitives_do_not_match_cpp_discs",
        "window_host_and_recovery_unqualified",
      ],
      openframeworks: ["live_input_replay_needs_host_adapter"],
    },
  };
}

export function lowerQuality(w: Workload, level: "density" | "resolution") {
  checkWorkload(w);
  const next =
    level === "density"
      ? { ...w, count: Math.max(1, Math.floor(w.count / 2)) }
      : {
          ...w,
          width: Math.max(16, Math.floor(w.width / 2)),
          height: Math.max(16, Math.floor(w.height / 2)),
        };
  return {
    workload: next,
    loss: level === "density" ? "half_particles" : "half_resolution",
    requiresApproval: true,
  };
}

export type LifecycleEvent =
  | { readonly type: "start" | "lost" | "restore" | "stop"; readonly generation: number }
  | {
      readonly type: "draw" | "resize";
      readonly generation: number;
      readonly width: number;
      readonly height: number;
    };

export function checkLifecycle(events: readonly LifecycleEvent[]) {
  let state: "new" | "ready" | "lost" | "stopped" = "new";
  let generation = 0;
  let restores = 0;
  const failures: { readonly index: number; readonly code: string }[] = [];
  for (const [index, event] of events.entries()) {
    if (event.type === "start" && state === "new" && event.generation === 1) {
      state = "ready";
      generation = event.generation;
    } else if (
      event.type === "restore" &&
      state === "lost" &&
      event.generation === generation + 1 &&
      restores < 2
    ) {
      state = "ready";
      generation = event.generation;
      restores++;
    } else if (event.generation !== generation || (state !== "ready" && state !== "lost")) {
      failures.push({ index, code: "stale_generation_or_inactive" });
    } else if (event.type === "lost" && state === "ready") {
      state = "lost";
    } else if (event.type === "stop") {
      state = "stopped";
    } else if ((event.type === "draw" || event.type === "resize") && state === "ready") {
      if (!bound(event.width, 16, 4096) || !bound(event.height, 16, 4096))
        failures.push({ index, code: "invalid_viewport" });
    } else {
      failures.push({ index, code: "invalid_transition" });
    }
  }
  if (state !== "stopped") failures.push({ index: events.length, code: "resources_not_disposed" });
  return { failures, restores };
}
