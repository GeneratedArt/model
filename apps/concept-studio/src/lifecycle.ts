import { sha256, structuredDigest } from "../../../packages/contracts/src/index.ts";
import {
  dispatchWorkflow,
  type ArtWorkflow,
} from "../../../packages/art-output-plans/src/workflow.ts";
import {
  refineFromReference,
  type VisualReference,
} from "../../../packages/visual-edit/src/reference.ts";
import { type EditRequest } from "../../../packages/visual-edit/src/refine.ts";
import { type VoiceInput } from "../../voice-input/src/voice.ts";
import { type ArtDialogue, type View } from "../../art-dialogue/src/history.ts";
import { type Bundle, plan, render, RetainedSelection, studioWorkflow, verify } from "./index.ts";

export function previewPlan(dialogue: ArtDialogue) {
  return { view: dialogue.view(), settings: plan(dialogue) };
}

function checkView(dialogue: ArtDialogue, view: View) {
  const current = dialogue.view();
  if (
    current.epoch !== view.epoch ||
    current.branch !== view.branch ||
    current.revision !== view.revision
  )
    throw new Error("stale_view");
}

export function proposeSpokenEdit(
  dialogue: ArtDialogue,
  voice: VoiceInput,
  transcriptRevision: number,
  view: View,
) {
  checkView(dialogue, view);
  const review = voice.accept(transcriptRevision);
  return dialogue.propose(review.text, view);
}

export async function renderApproved(
  dialogue: ArtDialogue,
  view: View,
  workflowDigest: string,
  authorize: (workflow: ArtWorkflow) => boolean,
  signal: AbortSignal,
  renderLocal: (
    dialogue: ArtDialogue,
    signal: AbortSignal,
  ) => Promise<ReturnType<typeof render>> = async (session, active) => render(session, active),
) {
  checkView(dialogue, view);
  const { selection, seed, regions } = dialogue.snapshot;
  if (regions.some(({ current, generated }) => current !== generated))
    throw new Error("manual_source_requires_reconciliation");
  const approvedPlan = plan(dialogue);
  if (approvedPlan.status !== "planned") throw new Error(approvedPlan.reason);
  return dispatchWorkflow(
    selection,
    studioWorkflow(seed, undefined, approvedPlan.workflow.syntheticInput),
    workflowDigest,
    authorize,
    async () => {
      checkView(dialogue, view);
      const stop = new AbortController();
      const active = AbortSignal.any([signal, stop.signal]);
      const attempt = dialogue.beginPreview(view, () => {
        stop.abort(new Error("preview_superseded"));
      });
      try {
        const result = await renderLocal(dialogue, active);
        active.throwIfAborted();
        if (
          result.status !== "rendered" ||
          result.receipt.workflow !== workflowDigest ||
          !verify(result)
        )
          throw new Error("unverified_studio_output");
        checkView(dialogue, view);
        if ((authorize(structuredClone(result.settings.workflow)) as unknown) !== true)
          throw new Error("dispatch_authorization_ended");
        active.throwIfAborted();
        if (!dialogue.finishPreview(attempt, result.receipt.digest))
          throw new Error("preview_superseded");
        return result;
      } finally {
        dialogue.cancelPreview(attempt);
      }
    },
    signal,
  );
}

export function proposeReferenceEdit(
  dialogue: ArtDialogue,
  view: View,
  before: Bundle,
  reference: VisualReference,
  region: Pick<EditRequest, "region" | "lockedRegion" | "outsideTolerancePixels">,
  authorize: (rightsDigest: string, rasterDigest: string) => boolean,
) {
  checkView(dialogue, view);
  const current = plan(dialogue);
  if (
    current.status !== "planned" ||
    current.workflow.digest !== before.receipt.workflow ||
    !verify(before)
  )
    throw new Error("stale_feedback_basis");
  const proposed = refineFromReference(
    before.program,
    {
      ...region,
      base: before.receipt.graph,
      frame: 18,
      candidateLimit: 2,
      controls: ["cycles"],
    },
    reference,
    authorize,
  );
  if (proposed.status !== "proposed") return proposed;
  const variant = proposed.feedback.variants.find(
    ({ edit }) =>
      edit.changes.length === 1 && edit.changes[0]?.from === 2 && edit.changes[0].to === 1,
  );
  if (variant === undefined) return { status: "no_applicable_revision" as const };
  const proposal = dialogue.propose("slow the outer layers", view);
  return {
    status: "review" as const,
    proposal,
    measurement: variant.measured,
    referenceDigest: proposed.referenceDigest,
    edit: variant.edit,
    inverse: variant.inverse,
  };
}

/** Verify and prepare exact, redacted assets for a caller who has explicitly retained this bundle. */
export function evidencePackage(bundle: Bundle, retained: RetainedSelection) {
  if (retained.selection !== bundle.receipt.digest || !verify(bundle))
    throw new Error("unapproved_evidence");
  const recipe = {
    schema: "generatedart.studio-recipe/v1",
    engine: "offline-visual-program-v1",
    direction: bundle.settings.direction,
    subjects: bundle.settings.workflow.subjectIds,
    palette: bundle.settings.palette,
    camera: bundle.settings.camera,
    graph: bundle.program,
    workflow: bundle.settings.workflow,
    syntheticInput: bundle.settings.workflow.syntheticInput ?? null,
  };
  const artifacts: Readonly<Record<string, string | Uint8Array>> = {
    ...bundle.source,
    "recipe.json": JSON.stringify(recipe, null, 2) + "\n",
    "art.svg": bundle.still,
    "art.png": Uint8Array.from(bundle.raster),
    "scene.json": bundle.scene,
    "scene.glb": Uint8Array.from(bundle.mesh),
    "loop.y4m": Uint8Array.from(bundle.video),
  };
  const record = {
    schema: "generatedart.studio-evidence/v1",
    evidenceClass: "synthetic",
    receipt: bundle.receipt,
    files: Object.entries(artifacts)
      .map(([name, bytes]) => ({
        name,
        sha256: sha256(bytes),
        byteLength: typeof bytes === "string" ? Buffer.byteLength(bytes) : bytes.byteLength,
      }))
      .sort((a, b) => a.name.localeCompare(b.name, "en")),
  } as const;
  return { record, digest: structuredDigest("concept-studio/v1/evidence", record), artifacts };
}
