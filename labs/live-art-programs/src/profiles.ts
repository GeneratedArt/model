import { parseScore, type Score } from "./score.ts";

export type Profile = "hydra" | "supercollider" | "faust" | "web-audio";

export const profiles = {
  hydra: {
    language: "JavaScript Hydra graph",
    executor: "Hydra synth visual renderer",
    qualification: "source-fixture",
  },
  supercollider: {
    language: "sclang score",
    executor: "scsynth non-realtime DSP",
    qualification: "source-fixture",
  },
  faust: {
    language: "Faust DSP",
    executor: "Faust compiler and offline architecture",
    qualification: "source-fixture",
  },
  "web-audio": {
    language: "JavaScript API",
    executor: "OfflineAudioContext",
    qualification: "optional-offline-runtime",
  },
} as const;

export function generate(profile: Profile, input: unknown): string {
  const { score } = parseScore(input);
  const frequency = score.initial.frequency;
  const gain = score.initial.gain / 1000;
  switch (profile) {
    case "hydra": {
      const rate = (frequency / 120).toFixed(3);
      const track = (control: "light" | "feedback") =>
        JSON.stringify(
          score.cues
            .filter((cue) => cue.control === control)
            .map(({ sample, value, rampSamples }) => [sample, value, rampSamples]),
        );
      const lines = [
        "// Original procedural visual pass for an approved offline Hydra renderer.",
        "// The host calls commitArtworkSample before drawing a frame.",
        "let artworkSample = 0",
        "function commitArtworkSample(sample) {",
        `  if (!Number.isSafeInteger(sample) || sample < 0 || sample >= ${score.frames}) throw new Error("artwork_sample")`,
        "  artworkSample = sample",
        "}",
        "function artworkValue(initial, track) {",
        "  let start = 0, from = initial, goal = initial, width = 0",
        "  const at = (sample) => width ? from + (goal - from) * Math.min(1, (sample - start) / width) : goal",
        "  for (const [sample, value, ramp] of track) {",
        "    if (sample > artworkSample) break",
        "    from = at(sample); start = sample; goal = value; width = ramp",
        "  }",
        "  return at(artworkSample) / 1000",
        "}",
        `const artworkLight = ${track("light")}`,
        `const artworkFeedback = ${track("feedback")}`,
        `const phase = osc(${rate}, 0.045, 0.28).color(0.42, 0.79, 0.72)`,
      ];
      let graph = score.visual.includes("gratings") ? "phase" : "solid(0.08, 0.12, 0.17)";
      if (score.visual.includes("envelope-light"))
        graph += `.brightness(() => artworkValue(${score.initial.light}, artworkLight))`;
      if (score.visual.includes("feedback")) {
        const amount = score.cues.some((cue) => cue.control === "feedback")
          ? `() => artworkValue(${score.initial.feedback}, artworkFeedback)`
          : (score.initial.feedback / 1000).toFixed(3);
        graph += `.blend(src(o0), ${amount})`;
      }
      lines.push(`${graph}.out(o0)`);
      return lines.join("\n") + "\n";
    }
    case "supercollider": {
      const events = score.cues
        .filter(
          (cue) => cue.control === "frequency" || cue.control === "gain" || cue.control === "pan",
        )
        .map(
          (cue) =>
            `    [${(cue.sample / score.sampleRate).toFixed(9)}, [\\n_set, 1000, \\${cue.control}, ${cue.control === "frequency" ? cue.value : cue.control === "gain" && score.mute ? 0 : cue.value / 1000}, \\slew, ${(cue.rampSamples / score.sampleRate).toFixed(9)}]],`,
        );
      return [
        "// Original scheduler data for a separately approved NRT host.",
        "(",
        "~sourceDef = SynthDef(\\originalResonator, { |frequency=360, gain=0, pan=0, slew=0.005|",
        `    RandSeed.ir(1, ${score.seed});`,
        "    Out.ar(0, Pan2.ar(LeakDC.ar(Ringz.ar(WhiteNoise.ar(0.035), Lag.kr(frequency, slew), 0.12)).tanh * Lag.kr(gain, slew), Lag.kr(pan, slew)));",
        "});",
        "~offlineEvents = [",
        `    [0.0, [\\s_new, \\originalResonator, 1000, 0, 0, \\frequency, ${frequency}, \\gain, ${score.mute ? 0 : gain}, \\pan, ${score.initial.pan / 1000}]],`,
        ...events,
        `    [${(score.frames / score.sampleRate).toFixed(9)}, [\\n_free, 1000]]`,
        "];",
        ")",
        "",
      ].join("\n");
    }
    case "faust":
      return [
        'import("stdfaust.lib");',
        "// The offline host owns sample time, control events and I/O.",
        `freq = hslider("frequency", ${frequency}, 40, 8000, 1) : si.smoo;`,
        `amp = hslider("gain", ${gain}, 0, 0.32, 0.001) : si.smoo;`,
        `pan = hslider("pan", ${score.initial.pan / 1000}, -1, 1, 0.001) : si.smoo;`,
        `mute = checkbox("mute") : si.smoo;`,
        `signal = os.osc(freq) * amp * ${score.mute ? "0" : "(1-mute)"};`,
        "process = signal <: *(sqrt((1-pan)*0.5)), *(sqrt((1+pan)*0.5));",
        "",
      ].join("\n");
    case "web-audio":
      return JSON.stringify({ format: "offline-webaudio/v1", score }, null, 2) + "\n";
    default:
      throw new Error("unknown_profile");
  }
}

export function cueSheet(score: Score) {
  return score.cues.map((cue) => ({ ...cue, atSeconds: cue.sample / score.sampleRate }));
}
