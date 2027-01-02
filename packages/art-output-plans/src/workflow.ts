import { isPlainObject, structuredDigest } from "../../contracts/src/index.ts";
import type { Selection } from "../../../research/art-direction/src/direction.ts";
import { buildPlan, type OutputPlan, type PlanRequest } from "./plan.ts";

export interface SyntheticInputBinding {
  readonly kind: "synthetic_sensor";
  readonly mappingDigest: string;
  readonly seed: number;
}

export interface WorkflowRequest {
  readonly version: 1;
  readonly seed: number;
  readonly outputs: readonly PlanRequest[];
  readonly syntheticInput?: SyntheticInputBinding;
  readonly audiovisual?: {
    readonly audioDigest: string;
    readonly audioRightsDigest: string;
    readonly sampleRate: 44100 | 48000;
  };
}

const digest = (value: unknown) =>
  typeof value === "string" && /^sha256:[a-f0-9]{64}$/u.test(value);

export function buildWorkflow(selection: Selection, request: WorkflowRequest) {
  const { outputs, seed, audiovisual, syntheticInput } = request;
  if (
    (request.version as unknown) !== 1 ||
    !Number.isSafeInteger(seed) ||
    seed < 0 ||
    seed > 0xffffffff ||
    !Array.isArray(request.outputs) ||
    outputs.length < 1 ||
    outputs.length > 5 ||
    Object.keys(request).some(
      (key) => !["version", "seed", "outputs", "audiovisual", "syntheticInput"].includes(key),
    ) ||
    new Set(outputs.map(({ medium }) => medium)).size !== outputs.length
  )
    throw new Error("invalid_workflow_request");
  if (
    syntheticInput !== undefined &&
    (!isPlainObject(syntheticInput) ||
      (syntheticInput.kind as unknown) !== "synthetic_sensor" ||
      !digest(syntheticInput.mappingDigest) ||
      syntheticInput.seed !== seed ||
      Object.keys(syntheticInput).length !== 3)
  )
    throw new Error("invalid_synthetic_input_binding");
  if (outputs.some((output) => output.seed !== undefined && output.seed !== seed))
    throw new Error("inconsistent_workflow_seed");
  const plans = outputs.map((output) => buildPlan(selection, { ...output, seed }));
  const first = plans[0];
  if (first === undefined || plans.some((output) => output.rightsDigest !== first.rightsDigest))
    throw new Error("inconsistent_workflow_rights");
  const video = plans.find(({ medium }) => medium === "video");
  let soundtrack = null;
  if (audiovisual !== undefined) {
    if (
      !video?.frameCount ||
      !video.durationMs ||
      !digest(audiovisual.audioDigest) ||
      !digest(audiovisual.audioRightsDigest) ||
      ![44100, 48000].includes(audiovisual.sampleRate) ||
      video.frameCount * 1000 !== video.durationMs * video.framesPerSecond ||
      (video.durationMs * audiovisual.sampleRate) % 1000 !== 0
    ) {
      throw new Error("invalid_audiovisual_plan");
    }
    const audio = {
      artifact: "synchronized_video_with_original_audio" as const,
      audioDigest: audiovisual.audioDigest,
      rightsDigest: audiovisual.audioRightsDigest,
      sampleRate: audiovisual.sampleRate,
      expectedSamples: (video.durationMs * audiovisual.sampleRate) / 1000,
      videoDigest: video.digest,
      after: video.jobs.slice(-1).map(({ id }) => id),
    };
    soundtrack = { ...audio, id: structuredDigest("art-workflow/v1/audiovisual", audio) };
  }
  const plan = {
    version: 1 as const,
    approval: first.approval,
    direction: first.direction,
    rightsDigest: first.rightsDigest,
    seed,
    subjectIds: first.anchors.subjects.map(({ id }) => id),
    plans,
    soundtrack,
    ...(syntheticInput === undefined ? {} : { syntheticInput: structuredClone(syntheticInput) }),
  };
  return { ...plan, digest: structuredDigest("art-workflow/v1", plan) };
}

export type ArtWorkflow = ReturnType<typeof buildWorkflow>;

export function compareStages(before: ArtWorkflow, after: ArtWorkflow) {
  const ids = (plan: ArtWorkflow) =>
    new Set([
      ...plan.plans.flatMap(({ jobs }) => jobs.map(({ id }) => id)),
      ...(plan.soundtrack === null ? [] : [plan.soundtrack.id]),
    ]);
  const prior = ids(before);
  const next = ids(after);
  return {
    retained: [...next].filter((id) => prior.has(id)),
    invalidated: [...prior].filter((id) => !next.has(id)),
    scheduled: [...next].filter((id) => !prior.has(id)),
  };
}

/** The host owns process limits, cancellation and authorization for each requested artifact. */
export async function dispatchWorkflow<T>(
  selection: Selection,
  request: WorkflowRequest,
  approvedDigest: string,
  authorize: (workflow: ArtWorkflow) => boolean,
  execute: (workflow: ArtWorkflow, signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
) {
  const plan = buildWorkflow(selection, request);
  if (plan.digest !== approvedDigest) throw new Error("stale_workflow_approval");
  if (plan.plans.some(({ unresolved }) => unresolved.length > 0))
    throw new Error("workflow_needs_review");
  signal.throwIfAborted();
  if ((authorize(structuredClone(plan)) as unknown) !== true) throw new Error("dispatch_denied");
  signal.throwIfAborted();
  const result = await execute(plan, signal);
  signal.throwIfAborted();
  return result;
}

export function outputFor(workflow: ArtWorkflow, medium: OutputPlan["medium"]): OutputPlan {
  const output = workflow.plans.find((plan) => plan.medium === medium);
  if (output === undefined) throw new Error("unplanned_medium");
  return output;
}
