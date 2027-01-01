import { verifyBundle, type ArtworkManifest } from "../../artwork-manifest/src/index.ts";
import { canonicalize } from "../../contracts/src/index.ts";
import { inspectProgram, type VisualProgram } from "../../visual-program/src/program.ts";
import { compileProject, type Target, type TargetProfile } from "./compiler.ts";

/** Rebuild the graph and bind the actual source tree to a previously issued recipe. */
export function verifyCompiledRecipe(
  manifest: ArtworkManifest,
  input: VisualProgram,
  profile: TargetProfile,
  allowLibrary?: (target: Target, revision: string, digest: string) => boolean,
) {
  const program = structuredClone(inspectProgram(input).program);
  const pickedFrame = profile.frame ?? 0;
  const project = compileProject(program, profile, allowLibrary);
  if (project.status !== "compiled") return { status: "refused" as const, reason: project.reason };
  if (project.dependency !== "complete")
    return { status: "refused" as const, reason: project.dependency };
  const bundle = verifyBundle(manifest, new Map(Object.entries(project.files)));
  if (bundle.status !== "verified") return bundle;
  const { frame, parameters, seed } = manifest;
  const params = program.controls.map(({ name, value, unit }) => ({
    name,
    value,
    unit,
    type: Number.isSafeInteger(value) ? "integer" : "number",
  }));
  const streams = program.nodes.flatMap(({ stream }) =>
    stream === null ? [] : [{ name: stream, algorithm: "mulberry32", seeding: "derived" }],
  );
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, "en");
  const clockMatches =
    project.target === "svg"
      ? frame.clock.mode === "static" &&
        frame.clock.captureFrames.length === 1 &&
        frame.clock.captureFrames[0] === pickedFrame
      : frame.clock.mode === "fixed-step" &&
        frame.clock.framesPerSecond === program.fps &&
        frame.clock.captureFrames.every((index) => index < program.frames);
  if (
    manifest.bundle.entrypoint !== project.entrypoint ||
    frame.width !== program.width ||
    frame.height !== program.height ||
    frame.devicePixelRatio !== 1 ||
    frame.outputColorSpace !== "srgb" ||
    frame.alpha !== "opaque" ||
    !clockMatches ||
    seed.seed32 !== program.seed ||
    canonicalize(parameters.toSorted(byName)) !== canonicalize(params.sort(byName)) ||
    canonicalize(seed.streams.toSorted(byName)) !== canonicalize(streams.sort(byName))
  )
    return { status: "refused" as const, reason: "recipe_controls_differ" };
  return { ...bundle, graph: project.graph, project: project.digest };
}
