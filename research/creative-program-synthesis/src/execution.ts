import {
  manifestDigest,
  type ArtworkManifest,
} from "../../../packages/artwork-manifest/src/index.ts";
import { structuredDigest } from "../../../packages/contracts/src/index.ts";
import {
  TARGETS,
  type Target,
  type TargetProfile,
} from "../../../packages/creative-compiler/src/compiler.ts";
import { verifyCompiledRecipe } from "../../../packages/creative-compiler/src/recipe.ts";
import { programDigest, type VisualProgram } from "../../../packages/visual-program/src/program.ts";
import { synthesizeFromLocalGateway } from "./gateway.ts";
import { reviewProgram, reviewRevision } from "./review.ts";
import { readIntent, type Candidate, type ProgramIntent } from "./synthesis.ts";

interface BuildOptions {
  readonly profile?: TargetProfile;
  readonly manifest?: ArtworkManifest;
  readonly allowLibrary?: (target: Target, revision: string, digest: string) => boolean;
}

/** Stage a reviewed graph and source tree. No proposed contents are evaluated as executable text. */
export function prepareArtwork(
  source: ProgramIntent,
  input: Candidate,
  options: BuildOptions = {},
) {
  const intent = readIntent(source);
  const candidate = structuredClone(input);
  const unchanged = (reason: string) => ({ status: "refused" as const, reason });
  if (programDigest(candidate.program) !== candidate.digest)
    return unchanged("candidate_identity_differs");
  const defaultProfile = {
    target: intent.target,
    revision: TARGETS[intent.target],
    ...(intent.target === "svg" ? { frame: 0 } : {}),
  };
  const profile = structuredClone(options.profile ?? defaultProfile);
  const review = reviewProgram(intent, candidate.program, profile, options.allowLibrary);
  if (review.status === "refused") return unchanged(review.reason);
  if (review.evidence.problems.length)
    return { status: "needs_revision" as const, diagnostics: review.evidence.problems };
  let manifest: string | null = null;
  let recipe: string | null = null;
  if (options.manifest) {
    const snapshot = structuredClone(options.manifest);
    const bound = verifyCompiledRecipe(snapshot, candidate.program, profile, options.allowLibrary);
    if (bound.status === "refused") return unchanged(bound.reason);
    if (bound.project !== review.project.digest) return unchanged("source_lineage_mismatch");
    manifest = manifestDigest(snapshot);
    recipe = bound.recipe;
  }
  return {
    status: "prepared" as const,
    brief: intent.briefDigest,
    method: candidate.method,
    graph: candidate.program,
    graphDigest: candidate.digest,
    rationale: candidate.rationale,
    constraints: {
      fixedFocus: intent.fixedFocus,
      lockedDensity: intent.lockedDensity,
      motion: intent.motion,
      preferredGeometry: intent.arrangement,
    },
    manifest,
    recipe,
    project: review.project,
    reference: { evidenceClass: review.evidenceClass, ...review.evidence },
    render: {
      status:
        review.project.dependency === "complete"
          ? ("awaiting_capture" as const)
          : ("blocked" as const),
      dependency: review.project.dependency,
    },
  };
}

/** Run the same prepared-candidate path after the operator-approved gateway returns. */
export async function prepareFromLocalGateway(
  intent: ProgramIntent,
  brief: string,
  ports: Parameters<typeof synthesizeFromLocalGateway>[2],
  options?: BuildOptions,
  signal?: AbortSignal,
) {
  const proposed = await synthesizeFromLocalGateway(intent, brief, ports, signal);
  const { inference, synthesis } = proposed;
  if (signal?.aborted || inference.status !== "SUGGESTED" || !synthesis.injectedCandidate)
    return { inference, artwork: null };
  // Do not turn a scripted gateway fallback into a model execution row.
  const artwork = prepareArtwork(intent, synthesis.injectedCandidate, options);
  return { inference, artwork };
}

export function rollbackStructuralRevision(
  current: VisualProgram,
  revision: Extract<ReturnType<typeof reviewRevision>, { status: "refined" }>,
) {
  if (
    programDigest(current) !== revision.revision.result ||
    programDigest(revision.rollback) !== revision.revision.base
  )
    return { status: "refused" as const, reason: "revision_identity_differs" };
  return { status: "restored" as const, program: structuredClone(revision.rollback) };
}

export function preparedReceipt(
  artwork: Extract<ReturnType<typeof prepareArtwork>, { status: "prepared" }>,
) {
  return structuredDigest("creative-prepared-receipt/v1", {
    brief: artwork.brief,
    graph: artwork.graphDigest,
    project: artwork.project.digest,
    manifest: artwork.manifest,
    recipe: artwork.recipe,
    frames: artwork.reference.frames.map(({ frame, rgbaDigest }) => ({ frame, rgbaDigest })),
  });
}
