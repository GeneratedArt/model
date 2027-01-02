import { draft, FOLD_BRIEF, FIXTURE_RIGHTS, render, revise, start, verify } from "./index.ts";
import { structuredDigest } from "../../../packages/contracts/src/index.ts";
import { runDemo, verifyDemo } from "../../creative-demo/src/pipeline.ts";
import { saveStudioBundle } from "./export.ts";
import { previewPlan, renderApproved } from "./lifecycle.ts";
import { mappedSensorStudy } from "./sensor.ts";
import { compareStages } from "../../../packages/art-output-plans/src/workflow.ts";

import { openCommission, previewCommission, renderCommission } from "./commissions.ts";

const args = process.argv.slice(2);
try {
  if (args[0] === "--commission-draft" && args.length === 2 && args[1] !== undefined) {
    console.log(JSON.stringify(previewCommission(args[1]), null, 2));
  } else if (
    args[0] === "--commission-plan" ||
    args[0] === "--commission-render" ||
    args[0] === "--commission-save"
  ) {
    const [command, id, direction, confirmedPlan, confirmedReceipt, directory] = args;
    const required =
      command === "--commission-plan" ? 3 : command === "--commission-render" ? 4 : 6;
    const slower = args.length === required + 1 && args.at(-1) === "--slower";
    if ((!slower && args.length !== required) || !id || !direction)
      throw new Error("invalid_commission_command");
    const opened = openCommission(id, direction, slower);
    if (opened.status === "blocked") {
      console.log(JSON.stringify(opened, null, 2));
      process.exitCode = 1;
    } else {
      try {
        if (command === "--commission-plan") {
          console.log(
            JSON.stringify(
              {
                ...opened.plan.settings,
                restorePoints: opened.session.history(),
              },
              null,
              2,
            ),
          );
        } else {
          if (!confirmedPlan) throw new Error("missing_plan_approval");
          const { bundle, diagnostics } = await renderCommission(
            opened,
            confirmedPlan,
            new AbortController().signal,
          );
          if (command === "--commission-save") {
            if (!confirmedReceipt || !directory) throw new Error("unapproved_evidence");
            console.log(
              JSON.stringify(saveStudioBundle(bundle, confirmedReceipt, directory), null, 2),
            );
          } else {
            console.log(
              JSON.stringify(
                {
                  receipt: bundle.receipt,
                  diagnostics,
                  history: opened.session.history(),
                  artistReview: "pending",
                },
                null,
                2,
              ),
            );
          }
        }
      } finally {
        opened.session.forget();
      }
    }
  } else if (args.length === 1 && args[0] === "--sensor") {
    const evidence = mappedSensorStudy();
    console.log(JSON.stringify(evidence, null, 2));
    if (evidence.status === "blocked") process.exitCode = 1;
  } else if (args.length === 1 && args[0] === "--lifecycle") {
    const session = start(draft(FOLD_BRIEF), "folded-forms", 14);
    const run = async () => {
      const queued = previewPlan(session);
      if (queued.settings.status !== "planned") throw new Error("unplanned_studio_fixture");
      return renderApproved(
        session,
        queued.view,
        queued.settings.workflow.digest,
        (workflow) => workflow.rightsDigest === FIXTURE_RIGHTS,
        new AbortController().signal,
      );
    };
    const baseline = await run();
    session.fork("slower", session.view());
    const changed = revise(session, "only slow the unfolding");
    const revision = await run();
    session.undo(session.view());
    const restored = await run();
    if (baseline.receipt.digest !== restored.receipt.digest) throw new Error("studio_undo_failed");
    const replay = runDemo({ fixture: "gradient-grid", seed: 17, preset: "lagoon" });
    if (!verifyDemo(replay)) throw new Error("fixture_replay_failed");
    const evidence = {
      schema: "generatedart.studio-lifecycle/v1",
      evidenceClass: "synthetic",
      baseline: baseline.receipt,
      revised: revision.receipt,
      restored: restored.receipt,
      changed,
      stages: compareStages(baseline.settings.workflow, revision.settings.workflow),
      history: session.history(),
      fixtureReplay: {
        recipe: replay.recipe,
        verdicts: replay.replays,
      },
      artistReview: "pending",
    };
    console.log(
      JSON.stringify(
        { ...evidence, digest: structuredDigest("concept-studio/v1/lifecycle", evidence) },
        null,
        2,
      ),
    );
    session.forget();
  } else if (
    args.length === 0 ||
    (args.length === 1 && args[0] === "--video") ||
    (args.length === 3 && (args[0] === "--save" || args[0] === "--save-revision"))
  ) {
    const session = start(draft(FOLD_BRIEF), "folded-forms", 14);
    if (args[0] === "--save-revision") revise(session, "only slow the unfolding");
    const result = render(session);
    if (result.status !== "rendered" || !verify(result))
      throw new Error("studio_fixture_unverified");
    if (args[0] === "--video") {
      process.stdout.write(result.video);
    } else if (args[1] !== undefined && args[2] !== undefined) {
      console.log(JSON.stringify(saveStudioBundle(result, args[2], args[1]), null, 2));
    } else {
      console.log(JSON.stringify(result.receipt, null, 2));
    }
  } else {
    console.error(
      "usage: node apps/concept-studio/src/cli.ts [--sensor | --video | --lifecycle | --commission-draft <fixture> | --commission-plan <fixture> <direction> | --commission-render <fixture> <direction> <plan-digest> | --commission-save <fixture> <direction> <plan-digest> <receipt> <private-root>]",
    );
    process.exitCode = 2;
  }
} catch (error) {
  console.error(
    error instanceof Error &&
      [
        "unapproved_evidence",
        "unknown_commission",
        "invalid_commission_command",
        "direction_unavailable",
        "missing_plan_approval",
        "stale_workflow_approval",
        "unsupported-brief",
        "unsupported-output-plans",
        "loop-rate-unsupported",
        "dispatch_denied",
        "dispatch_authorization_ended",
      ].includes(error.message)
      ? error.message
      : "studio_fixture_unverified",
  );
  process.exitCode = 1;
}
