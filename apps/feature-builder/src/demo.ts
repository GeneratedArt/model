import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { REVISION } from "../../review/src/index.ts";
import { SOURCE_CONTEXT } from "../../../labs/platform-twin/src/index.ts";
import { FIXTURE_SCOPES, proposeFixturePatch } from "./index.ts";
import { buildFixture, draftFixturePlan } from "./workflow.ts";

const [mode, scratch, sourceRevision, extra] = process.argv.slice(2);
if (
  mode !== "--fixture-only" ||
  !scratch ||
  !sourceRevision ||
  !REVISION.test(sourceRevision) ||
  extra !== undefined
)
  throw new Error(
    "usage: node apps/feature-builder/src/demo.ts --fixture-only <private-scratch> <local-main-sha>",
  );
const cwd = fileURLToPath(new URL("../../..", import.meta.url));
const pinned = () =>
  execFileSync("git", ["rev-parse", "--verify", "refs/remotes/origin/main"], {
    cwd,
    encoding: "utf8",
    timeout: 5000,
    maxBuffer: 1024,
  }).trim();
if (pinned() !== sourceRevision) throw new Error("fixture-source-revision-unavailable");

const scenarios = [];
for (const feature of ["preview-field", "queue-recovery", "render-framing"] as const) {
  const request = { feature, sourceRevision, maxAttempts: 2, wallMs: 20000 };
  const context = () => ({
    currentBase: pinned(),
    issues: [],
    activePaths: [],
    owners: new Map(FIXTURE_SCOPES[feature].map((path) => [path, "fixture-owner"])),
    revisions: {
      "GeneratedArt/model": sourceRevision,
      "GeneratedArt/website": SOURCE_CONTEXT.website.revision,
      "GeneratedArt/platform": SOURCE_CONTEXT.platform.revision,
    },
  });
  const planned = draftFixturePlan(request, context());
  if (planned.status !== "draft") throw new Error("fixture-plan-refused");
  const result = await buildFixture(request, context, {
    scratch,
    approval: {
      draft: planned.draft,
      reviewer: "fixture-operator",
      writer: "fixture-implementer",
      approved: true,
    },
    ...(feature === "preview-field"
      ? {
          proposals: (base: string) => {
            const good = proposeFixturePatch(base, feature);
            return [
              { ...good, changes: { "worker/routes.json": '{"preview":true,"retry":false}\n' } },
              good,
            ];
          },
        }
      : {}),
  });
  scenarios.push({ feature, ...result });
}
console.log(JSON.stringify({ version: 1, evidenceClass: "synthetic", scenarios }, null, 2));
if (scenarios.some(({ status }) => status !== "ready-for-human-review")) process.exitCode = 1;
