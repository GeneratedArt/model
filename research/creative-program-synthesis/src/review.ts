import { compileProject, TARGETS } from "../../../packages/creative-compiler/src/compiler.ts";
import {
  inspectProgram,
  programDigest,
  type VisualProgram,
} from "../../../packages/visual-program/src/program.ts";
import { observeComposition } from "./observations.ts";
import { type Candidate, type ProgramIntent, repairFrozenMotion } from "./synthesis.ts";

/** Recompute public evidence from the submitted graph. Candidate diagnostics are never input. */
export function reviewProgram(intent: ProgramIntent, input: VisualProgram) {
  const { program } = inspectProgram(input);
  const density = program.controls.find(({ name }) => name === "density");
  if (
    program.seed !== intent.seed ||
    program.width !== intent.width ||
    program.height !== intent.height ||
    program.frames !== intent.frames ||
    density?.value !== intent.density ||
    density.locked !== intent.lockedDensity ||
    program.palette.length !== intent.palette.length ||
    program.palette.some((colour, index) => colour !== intent.palette[index])
  )
    return { status: "refused" as const, reason: "artist_constraints_differ" };
  const project = compileProject(program, {
    target: intent.target,
    revision: TARGETS[intent.target],
    ...(intent.target === "svg" && !intent.motion ? { frame: 0 } : {}),
  });
  if (project.status !== "compiled") return { status: "refused" as const, reason: project.reason };
  const observations = observeComposition(program);
  const repeated = observeComposition(program);
  const problems = [];
  if (observations.frames.some(({ visible }) => visible === 0)) problems.push("empty_frame");
  if (observations.moving !== intent.motion)
    problems.push(intent.motion ? "frozen_motion" : "unexpected_motion");
  if (
    intent.fixedFocus &&
    (program.background === program.palette.at(-1) ||
      !program.nodes.some(({ op }) => op === "centre") ||
      observations.frames.some(({ focusVisible }) => !focusVisible))
  )
    problems.push("focus_not_visible");
  if (
    observations.frames.some(
      ({ rgbaDigest }, index) => rgbaDigest !== repeated.frames[index]?.rgbaDigest,
    )
  )
    problems.push("replay_differs");
  return {
    status: "observed" as const,
    evidenceClass: "synthetic" as const,
    artistReview: "pending" as const,
    evidence: { ...observations, problems },
    project,
  };
}

/** At most one reversible structural edit, admitted only after a fresh render comparison. */
export function reviewRevision(intent: ProgramIntent, proposal: Candidate) {
  const before = reviewProgram(intent, proposal.program);
  if (
    before.status !== "observed" ||
    before.evidence.problems.length !== 1 ||
    before.evidence.problems[0] !== "frozen_motion"
  )
    return { status: "unchanged" as const, before };
  const repair = repairFrozenMotion(intent, proposal);
  if (repair.status !== "repaired") return { status: "unchanged" as const, before };
  const after = reviewProgram(intent, repair.repaired);
  if (after.status !== "observed" || after.evidence.problems.length)
    return { status: "rolled_back" as const, before, rejected: after, program: repair.rollback };
  return {
    status: "refined" as const,
    before,
    after,
    program: repair.repaired,
    rollback: repair.rollback,
    revision: {
      base: programDigest(repair.rollback),
      result: programDigest(repair.repaired),
      changedNodes: ["repair-motion", "ink"],
      reason: "frozen_motion",
    },
  };
}
