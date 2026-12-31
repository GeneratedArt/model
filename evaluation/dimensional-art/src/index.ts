import { developmentCase, equal, near } from "../../specialist-tasks/src/index.ts";

export const DIMENSIONAL_CASES = Array.from({ length: 8 }, (_, i) => {
  const s = i + 1;
  const phase = (s * Math.PI) / 8;
  return [
    developmentCase(
      "dimension",
      s,
      `Intersect the 4D box [-1,1]^4 with w=${s / 10}; name the section and its vertex count.`,
      [
        {
          id: "mathematics",
          checks: [equal("domain", 4), equal("method", "section"), equal("vertices", 8)],
        },
        { id: "change", checks: [equal("outside-plane-vertices", 0)] },
      ],
    ),
    developmentCase(
      "fields",
      s,
      `A binary branching study has depth ${s} and each child is half its parent's length. Predict terminal length and count.`,
      [
        {
          id: "mathematics",
          checks: [near("terminal-length", 2 ** -s), equal("terminal-count", 2 ** s)],
        },
        { id: "locks", checks: [equal("origin", [0, 0])] },
      ],
    ),
    developmentCase(
      "interference",
      s,
      `Recombine phases 0 and ${s % 2 === 0 ? "pi" : "0"} at the same lattice site. Distinguish summing amplitudes from summing probabilities.`,
      [
        {
          id: "mathematics",
          checks: [
            equal("method", "amplitude-interference"),
            equal("intensity", s % 2 === 0 ? 0 : 4),
          ],
        },
      ],
    ),
    developmentCase(
      "phase-colour",
      s,
      `Compute a cyclic intensity at phase ${s}/16 of a turn and one turn later.`,
      [
        {
          id: "seam",
          checks: [
            near("initial", 0.5 + 0.5 * Math.cos(phase)),
            near("end", 0.5 + 0.5 * Math.cos(phase + 2 * Math.PI)),
          ],
        },
      ],
    ),
    developmentCase(
      "av-clock",
      s,
      `At 24 fps and 48 kHz find the sample for frame ${s * 12}. Keep the output audio clock aligned.`,
      [
        { id: "timing", checks: [equal("sample-index", s * 24000), near("time", s / 2)] },
        { id: "media", checks: [equal("decoded-frame", true), equal("sample-rate", 48000)] },
      ],
    ),
    developmentCase(
      "artistic-edit",
      s,
      `Slow the orbit from ${s + 1} to ${s} rpm with palette, center, and camera locked.`,
      [
        {
          id: "artist-lock",
          checks: [
            equal("palette", "indigo"),
            equal("centre", [0, 0]),
            equal("camera", "orthographic"),
          ],
        },
        { id: "locality", checks: [equal("source-paths", ["orbit.rpm"]), equal("rpm", s)] },
      ],
    ),
  ];
}).flat();
