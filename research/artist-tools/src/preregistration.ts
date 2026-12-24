import { structuredDigest } from "@generatedart/contracts";

export const ARMS = ["manual", "code_only", "code_and_image"] as const;
export type Arm = (typeof ARMS)[number];

/** Fixed before any participant starts. The task set pins its digest, so a later edit shows. */
export const PREREGISTRATION = {
  version: 1,
  question:
    "Does an internal assistant help diagnose artwork problems without overriding authorship?",
  arms: {
    manual: "A person with the brief, the source and the rendered frames. No assistant.",
    code_only: "An assistant with the brief and the source.",
    code_and_image: "An assistant with the brief, the source and the rendered frames.",
  },
  budget: { activeMsPerTask: 900_000, attempts: 1 },
  minimumParticipants: 3,
  minimumReproductions: 2,
  primaryOutcome: "Fixes accepted by two blinded reviewers",
  reportedSeparately: [
    "unsupported conclusions",
    "defect localization",
    "changes to protected lines",
    "reviewer disagreement",
    "artist vetoes",
    "review minutes",
    "cost per accepted result",
  ],
  comparison: "Paired by task, two-sided exact sign test, code_and_image against code_only",
  rules: [
    "Nobody sees one task under two arms.",
    "Reviewers do not know the arm, the participant or the cost.",
    "Unfinished work counts against its arm and is never dropped.",
    "An artist veto stands, whatever the reviewers say.",
    "There is no combined score.",
  ],
} as const;

export const preregistrationDigest = structuredDigest(
  "artist-tools-preregistration/v1",
  PREREGISTRATION,
);
