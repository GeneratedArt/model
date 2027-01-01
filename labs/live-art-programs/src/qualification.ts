import { accessSync, constants, statSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, join } from "node:path";
import { generate, profiles, type Profile } from "./profiles.ts";
import { parseScore, type Score } from "./score.ts";

type Host = "hydra-synth" | "sclang" | "scsynth" | "faust" | "offline-audio-context";
export type Inventory = Readonly<Record<Host, boolean>>;

const requirements: Readonly<Record<Profile, readonly Host[]>> = {
  hydra: ["hydra-synth"],
  supercollider: ["sclang", "scsynth"],
  faust: ["faust"],
  "web-audio": ["offline-audio-context"],
};

export function installedHosts(): Inventory {
  function hasExecutable(name: string) {
    return (process.env["PATH"] ?? "")
      .split(delimiter)
      .filter(Boolean)
      .some((folder) => {
        try {
          const path = join(folder, name);
          accessSync(path, constants.X_OK);
          return statSync(path).isFile();
        } catch {
          return false;
        }
      });
  }
  let hydra = false;
  try {
    createRequire(import.meta.url).resolve("hydra-synth");
    hydra = true;
  } catch {
    // Resolution only. The package is never imported or fetched by this probe.
  }
  return {
    "hydra-synth": hydra,
    sclang: hasExecutable("sclang"),
    scsynth: hasExecutable("scsynth"),
    faust: hasExecutable("faust"),
    "offline-audio-context": Object.hasOwn(globalThis, "OfflineAudioContext"),
  };
}

export function profilePlan(profile: Profile, value: unknown, hosts: Inventory) {
  const { score, digest } = parseScore(value);
  if (!Object.hasOwn(requirements, profile)) throw new Error("unknown_profile");
  const missing = requirements[profile].filter((name) => !hosts[name]);
  return {
    version: 1,
    evidenceClass: "synthetic" as const,
    profile,
    scoreDigest: digest,
    source: generate(profile, score),
    host: profiles[profile].executor,
    required: requirements[profile],
    missing,
    status: missing.length === 0 ? "runtime-present-execution-unmeasured" : "runtime-unavailable",
    clocks: { sampleRate: score.sampleRate, frames: score.frames, fps: score.fps },
    editBoundaries: score.editBoundaries,
    mappings:
      profile === "hydra"
        ? "host-supplied-visual-cues"
        : profile === "supercollider"
          ? "authored-nonrealtime-score"
          : profile === "faust"
            ? "host-supplied-sample-cues"
            : "offline-automation",
    cues: profileCues(profile, score),
    fallback: "silent-static",
  };
}

function profileCues(profile: Profile, score: Score) {
  return score.cues
    .filter(({ control }) => {
      const visual = control === "feedback" || control === "light";
      return profile === "hydra" ? visual : !visual;
    })
    .map((cue) => ({ ...cue, value: score.mute && cue.control === "gain" ? 0 : cue.value }));
}
