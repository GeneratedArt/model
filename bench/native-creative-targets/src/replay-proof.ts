import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { structuredDigest } from "../../../packages/contracts/src/index.ts";
import { nativeProjects, simulate } from "./workload.ts";

const DRIVER = `mod workload;
mod replay;

fn main() {
    assert_eq!(replay::FIXED_HZ, 60);
    let mut state = replay::start();
    for tick in 0..replay::TICKS { assert!(replay::step(&mut state, tick)); }
    assert!(!replay::step(&mut state, replay::TICKS));
    for (id, p) in state.particles.iter().enumerate() {
        println!("{} {} {} {} {}", id, p.x, p.y, p.vx, p.vy);
    }
}
`;

/** Compile the emitted replay for one fixed original fixture. The renderer is a separate host. */
export function proveRustReplay() {
  const tool = process.env["GART_RUSTC"] ?? "rustc";
  const version = spawnSync(tool, ["--version"], { encoding: "utf8", timeout: 5000 });
  if ((version.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT")
    return { status: "unavailable", reason: "compiler_missing" };
  if (version.status !== 0) throw new Error("compiler_version_probe_failed");
  const workload = {
    version: 1,
    fixedHz: 60,
    seed: 2027,
    width: 96,
    height: 64,
    count: 16,
    ticks: 48,
  } as const;
  const events = [
    { tick: 0, xPixels: 41, yPixels: 12 },
    { tick: 47, xPixels: 11, yPixels: 38 },
  ];
  const project = nativeProjects(workload, events);
  const files = {
    "main.rs": DRIVER,
    "workload.rs": project.rust["workload.rs"],
    "replay.rs": project.rust["replay.rs"],
  };
  const directory = mkdtempSync(join(tmpdir(), "gart-rust-replay-"));
  try {
    for (const [path, content] of Object.entries(files))
      writeFileSync(join(directory, path), content, { mode: 0o600 });
    const binary = join(directory, "compare");
    const start = performance.now();
    const built = spawnSync(tool, ["--edition=2024", "-O", "main.rs", "-o", binary], {
      encoding: "utf8",
      cwd: directory,
      timeout: 15000,
      maxBuffer: 64_000,
    });
    const buildMs = performance.now() - start;
    if (built.status !== 0)
      return {
        status: "build_failed",
        diagnostic: (built.error?.message ?? built.stderr).slice(0, 1000),
      };
    const born = performance.now();
    const result = spawnSync(binary, [], {
      encoding: "utf8",
      cwd: directory,
      timeout: 5000,
      maxBuffer: 64_000,
    });
    const replayMs = performance.now() - born;
    if (result.status !== 0) throw new Error("generated_rust_replay_failed");
    const particles = result.stdout
      .trim()
      .split("\n")
      .map((row, i) => {
        const values = row.split(" ").map(Number);
        const [id, x, y, vx, vy] = values;
        if (values.length !== 5 || id !== i || !values.every(Number.isSafeInteger))
          throw new Error("invalid_generated_rust_particle");
        return { id, x, y, vx, vy };
      });
    const observed = structuredDigest("native-creative/v1/particles", particles);
    const expected = simulate(workload, events).digest;
    return {
      status: observed === expected ? "matched" : "drift",
      compiler: version.stdout.trim(),
      engine: "cpu",
      source: structuredDigest("native-creative/v1/replay-proof", files),
      replay: project.replayDigest,
      observed,
      expected,
      buildMs,
      replayMs,
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
