import { previewArtisticIntent } from "../../../native/contracts/src/artist-brief/intent.ts";
import { nextQuestion } from "../../../native/contracts/src/artist-brief/parser.ts";
import { type ArtDialogue } from "../../art-dialogue/src/history.ts";
import { diagnoseBundle } from "./diagnostics.ts";
import {
  FOLD_BRIEF,
  FIXTURE_RIGHTS,
  compare,
  draft,
  revise,
  start,
  startSensorCommission,
} from "./index.ts";
import { previewPlan, renderApproved } from "./lifecycle.ts";

const commissions = {
  fold: { brief: FOLD_BRIEF, seed: 14, sensor: false },
  "after-storm": {
    brief:
      "the silence after a storm; two green forms circle an empty centre; keep the centre fixed; use no red; drift; make a six-second loop",
    seed: 31,
    sensor: false,
  },
  "sensor-wave": {
    brief:
      "four blue forms circle an empty centre; point field; keep the centre fixed; use no red; drift; make a six-second loop",
    seed: null,
    sensor: true,
  },
} as const;

type Direction = Parameters<typeof start>[1];

function commission(id: string) {
  if (!Object.hasOwn(commissions, id)) throw new Error("unknown_commission");
  return commissions[id as keyof typeof commissions];
}

/** Inspect private typed words as redacted spans. This step grants no rendering or retention. */
export function reviewConcept(text: string, language = "en") {
  const brief = draft(text, language);
  const question = nextQuestion(brief);
  return {
    intent: previewArtisticIntent(brief),
    question,
    alternatives:
      question === null ? compare(brief) : { directions: [], limit: "brief_needs_review" },
  };
}

export function previewCommission(id: string) {
  return reviewConcept(commission(id).brief);
}

export function openCommission(id: string, chosen: string, slower = false) {
  const fixture = commission(id);
  const brief = draft(fixture.brief);
  if (!compare(brief).directions.some(({ structure }) => structure.id === chosen))
    throw new Error("direction_unavailable");
  const direction = chosen as Direction;
  let session: ArtDialogue;
  if (fixture.sensor) {
    const source = startSensorCommission(brief, direction);
    if (source.status !== "started") return source;
    session = source.session;
  } else {
    session = start(brief, direction, fixture.seed);
  }
  if (slower) {
    session.fork("slower", session.view());
    revise(session, "only slow the unfolding");
  }
  return { status: "opened" as const, session, plan: previewPlan(session) };
}

export async function renderCommission(
  opened: Extract<ReturnType<typeof openCommission>, { status: "opened" }>,
  confirmedPlan: string,
  signal: AbortSignal,
) {
  const { session, plan } = opened;
  const bundle = await renderApproved(
    session,
    plan.view,
    confirmedPlan,
    ({ rightsDigest }) => rightsDigest === FIXTURE_RIGHTS,
    signal,
  );
  const diagnostics = diagnoseBundle(bundle);
  if (diagnostics.status === "refused") throw new Error(diagnostics.reason);
  return { bundle, diagnostics };
}
