import {
  compileProject,
  TARGETS,
  type Target,
  type TargetProfile,
} from "../../../packages/creative-compiler/src/compiler.ts";
import {
  inspectProgram,
  programDigest,
  type VisualProgram,
} from "../../../packages/visual-program/src/program.ts";
import { observeComposition } from "./observations.ts";
import { type Candidate, type ProgramIntent, readIntent, repairFrozenMotion } from "./synthesis.ts";

/** Recompute public evidence from the submitted graph. Candidate diagnostics are never input. */
export function reviewProgram(
  source: ProgramIntent,
  input: VisualProgram,
  profile?: TargetProfile,
  allowLibrary?: (target: Target, revision: string, digest: string) => boolean,
) {
  const intent = readIntent(source);
  const { program } = inspectProgram(input);
  const density = program.controls.find(({ name }) => name === "density");
  if (
    (profile !== undefined && profile.target !== intent.target) ||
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
  const project = compileProject(
    program,
    profile ?? {
      target: intent.target,
      revision: TARGETS[intent.target],
      ...(intent.target === "svg" && !intent.motion ? { frame: 0 } : {}),
    },
    allowLibrary,
  );
  if (project.status !== "compiled") return { status: "refused" as const, reason: project.reason };
  const observations = observeComposition(program);
  const repeated = observeComposition(program);
  const problems = [];
  if (observations.frames.some(({ visible }) => visible === 0)) problems.push("empty_frame");
  if (observations.frames.some(({ visible, outerVisible }) => visible > 0 && outerVisible === 0))
    problems.push("missing_outer_shape");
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

/** Admit a reversible change only when one specific public fault has cleared. */
export function reviewRevision(intent: ProgramIntent, proposal: Candidate) {
  const before = reviewProgram(intent, proposal.program);
  if (before.status !== "observed" || before.evidence.problems.length !== 1)
    return { status: "unchanged" as const, before };
  const base = inspectProgram(proposal.program).program;
  if (programDigest(base) !== proposal.digest) return { status: "unchanged" as const, before };
  const [reason] = before.evidence.problems;
  let changed: VisualProgram | undefined;
  let changedNodes: string[] = [];
  if (reason === "frozen_motion") {
    const repair = repairFrozenMotion(intent, proposal);
    if (repair.status === "repaired") {
      changed = repair.repaired;
      changedNodes = ["repair-motion", "ink"];
    }
  } else if (reason === "focus_not_visible") {
    const output = base.nodes.find(({ id }) => id === base.output);
    const layer = base.nodes.find(({ op, id }) => op === "blend" && id === output?.inputs[0]);
    if (layer?.id === "composition" && layer.inputs.length === 2 && layer.inputs[0] === "accent") {
      changed = {
        ...base,
        nodes: base.nodes.map((node) =>
          node === layer ? { ...node, inputs: [...layer.inputs].reverse() } : node,
        ),
      };
      changedNodes = [layer.id];
    }
  }
  if (!changed) return { status: "unchanged" as const, before };
  const after = reviewProgram(intent, changed);
  if (after.status !== "observed" || after.evidence.problems.length)
    return { status: "rolled_back" as const, before, rejected: after, program: base };
  return {
    status: "refined" as const,
    before,
    after,
    program: changed,
    rollback: base,
    revision: {
      base: programDigest(base),
      result: programDigest(changed),
      changedNodes,
      reason,
    },
  };
}
