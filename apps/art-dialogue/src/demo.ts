import {
  approveBrief,
  semanticControls,
} from "../../../native/contracts/src/artist-brief/brief.ts";
import { parseBrief } from "../../../native/contracts/src/artist-brief/parser.ts";
import { buildPlan } from "../../../packages/art-output-plans/src/plan.ts";
import { alternatives, selectDirection } from "../../../research/art-direction/src/direction.ts";
import { ArtDialogue } from "./history.ts";

const prompt =
  "the silence after a storm, three blue forms, keep the centre fixed, no flashing, six-second loop";
const approved = approveBrief(parseBrief(prompt, "en"), 1);
const options = alternatives(approved).directions;
const studio = new ArtDialogue(selectDirection(approved, "flow-lines"), 31);
const proposal = studio.propose(
  "keep the centre fixed, slow the outer layers and use no red",
  studio.view(),
);
studio.accept(proposal);
const snapshot = studio.snapshot;
const plan = buildPlan(snapshot.selection, {
  medium: "video",
  method: "procedural_video",
  targetVersion: 1,
  camera: "front",
  width: 960,
  height: 540,
  frameAtMs: null,
  requestedBudgetMs: 20_000,
  rightsDigest: `sha256:${"a".repeat(64)}`,
});
studio.undo(studio.view());
console.log(
  JSON.stringify(
    {
      evidenceClass: "synthetic",
      alternatives: options.map(({ structure }) => ({
        algorithm: structure.algorithm,
        schematic: structure.schematic,
      })),
      edit: proposal.changed,
      plan: {
        method: plan.method,
        expectedArtifact: plan.artifact,
        frameCount: plan.frameCount,
        unresolved: plan.unresolved,
      },
      restored: semanticControls(studio.snapshot.selection.approved.brief),
    },
    null,
    2,
  ),
);
