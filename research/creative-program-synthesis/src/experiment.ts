import { performance } from "node:perf_hooks";
import { spawnSync } from "node:child_process";
import { structuredDigest } from "../../../packages/contracts/src/index.ts";
import { applyEdit } from "../../../packages/visual-program/src/edit.ts";
import { TARGETS } from "../../../packages/creative-compiler/src/compiler.ts";
import { reviewProgram, reviewRevision } from "./review.ts";
import { type ProgramIntent, synthesize } from "./synthesis.ts";

const targets = ["canvas", "p5", "svg", "three", "svg", "canvas", "three", "p5"] as const;
const arrangements = ["contours", "folds", "constellation", "current"] as const;
const density = [7, 11, 12, 14, 16, 9, 17, 15];
const fixture = targets.map((target, index): ProgramIntent => ({
  version: 1,
  briefDigest: structuredDigest("creative-algorithms/v1/brief", {
    index,
    target,
    arrangement: arrangements[index % arrangements.length],
  }),
  target,
  width: 76 + 4 * (index % 2),
  height: 72,
  frames: 31,
  seed: 208 + index,
  palette: index % 2 ? ["#f1c784", "#9dcbf2"] : ["#79e5ca", "#ffc889"],
  arrangement: arrangements[index % arrangements.length] ?? "folds",
  motion: target !== "svg",
  fixedFocus: index % 2 === 0,
  density: density[index] ?? 12,
  lockedDensity: true,
}));

const rows = fixture.map((intent) => {
  const start = performance.now();
  const result = synthesize(intent);
  const graphs = result.candidates.map((candidate) => {
    const observed = reviewProgram(intent, candidate.program);
    if (observed.status !== "observed") throw new Error(observed.reason);
    const { project, evidence } = observed;
    for (const [file, text] of Object.entries(project.files)) {
      if (!file.endsWith(".mjs")) continue;
      const syntax = spawnSync(process.execPath, ["--check", "--input-type=module"], {
        input: text,
        timeout: 5000,
      });
      if (syntax.status !== 0) throw new Error("generated_source_syntax");
    }
    const control = candidate.program.controls.find(({ locked }) => !locked);
    let sensitivity = null;
    if (control !== undefined) {
      const changed = applyEdit(candidate.program, {
        base: candidate.digest,
        changes: [{ control: control.name, from: control.value, to: control.maximum }],
      });
      const edited = reviewProgram(intent, changed.program);
      sensitivity = {
        control: control.name,
        changed:
          edited.status === "observed" &&
          evidence.frames.some(
            ({ rgbaDigest }, index) => rgbaDigest !== edited.evidence.frames[index]?.rgbaDigest,
          ),
        restored: applyEdit(changed.program, changed.inverse).digest === candidate.digest,
      };
    }
    return {
      graph: candidate.digest,
      project: project.digest,
      library: project.dependency,
      compiled: true,
      problems: evidence.problems,
      frameDigests: evidence.frames.map(({ rgbaDigest }) => rgbaDigest),
      perFrameWork: evidence.work,
      sensitivity,
    };
  });
  const baseline = result.baseline === null ? null : reviewProgram(intent, result.baseline.program);
  // The published fault exercises the bounded repair path against a deliberately still graph.
  const still = intent.motion ? synthesize({ ...intent, motion: false }).candidates[0] : undefined;
  const revision = still === undefined ? null : reviewRevision(intent, still);
  return {
    target: intent.target,
    revision: TARGETS[intent.target],
    intent: result.intentDigest,
    candidates: graphs,
    distinctGraphs: new Set(graphs.map(({ graph }) => graph)).size,
    distinctVisualSequences: new Set(graphs.map(({ frameDigests }) => frameDigests.join("/"))).size,
    retrievedBaseline:
      baseline === null
        ? "unavailable"
        : baseline.status === "observed"
          ? baseline.evidence.problems
          : baseline.reason,
    injectedFault: revision?.status ?? "not_applicable",
    milliseconds: performance.now() - start,
  };
});

console.log(
  JSON.stringify(
    {
      version: 1,
      evidenceClass: "synthetic",
      dataset: structuredDigest("creative-algorithms/v1/cohort", fixture),
      measurements: rows,
      peakRssKiB: process.platform === "linux" ? process.resourceUsage().maxRSS : null,
      browser: "unqualified",
      artistReview: "pending",
    },
    null,
    2,
  ),
);
