import { structuredDigest } from "../../../packages/contracts/src/index.ts";
import { createReviewPacket, REVISION } from "../../review/src/index.ts";
import { evaluate, runtimeFeatures } from "./oracle.ts";

type File =
  | "worker/routes.json"
  | "data/schema.json"
  | "client/contract.json"
  | "queue/contract.json"
  | "renderer/framing.json";
export type Feature = "preview-field" | "queue-recovery" | "render-framing";
export type FixtureFiles = Readonly<Record<File, string>>;
export const BASE_FILES: FixtureFiles = Object.freeze({
  "worker/routes.json": '{"preview":false,"retry":false}\n',
  "data/schema.json": '{"preview":false}\n',
  "client/contract.json": '{"preview":false}\n',
  "queue/contract.json": '{"retry":false}\n',
  "renderer/framing.json": '{"inset":false}\n',
});
export const FIXTURE_SCOPES = {
  "preview-field": ["worker/routes.json", "data/schema.json", "client/contract.json"],
  "queue-recovery": ["worker/routes.json", "queue/contract.json"],
  "render-framing": ["renderer/framing.json"],
} as const;
const POLICY = structuredDigest("platform-patch-policy/v1", {
  maxBytes: 2048,
  scopes: FIXTURE_SCOPES,
});

export interface FixturePatch {
  schema: "generatedart.fixture-patch/v1";
  repository: "GeneratedArt/model";
  base: string;
  feature: Feature;
  changes: Readonly<Record<string, string>>;
}

export function proposeFixturePatch(base: string, feature: Feature): FixturePatch {
  const changes =
    feature === "preview-field"
      ? {
          "worker/routes.json": '{"preview":true,"retry":false}\n',
          "data/schema.json": '{"preview":true}\n',
          "client/contract.json": '{"preview":true}\n',
        }
      : feature === "queue-recovery"
        ? {
            "worker/routes.json": '{"preview":false,"retry":true}\n',
            "queue/contract.json": '{"retry":true}\n',
          }
        : { "renderer/framing.json": '{"inset":true}\n' };
  return {
    schema: "generatedart.fixture-patch/v1",
    repository: "GeneratedArt/model",
    base,
    feature,
    changes,
  };
}

export function fixtureCandidateFiles(value: unknown, pinned: string) {
  if (
    !value ||
    typeof value !== "object" ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    Object.keys(value).sort().join() !== "base,changes,feature,repository,schema"
  )
    return null;
  const raw = value as Record<string, unknown>;
  if (
    raw["schema"] !== "generatedart.fixture-patch/v1" ||
    raw["repository"] !== "GeneratedArt/model" ||
    raw["base"] !== pinned ||
    !REVISION.test(pinned) ||
    typeof raw["feature"] !== "string" ||
    !Object.hasOwn(FIXTURE_SCOPES, raw["feature"]) ||
    !raw["changes"] ||
    typeof raw["changes"] !== "object" ||
    Object.getPrototypeOf(raw["changes"]) !== Object.prototype
  )
    return null;
  const proposal = value as FixturePatch;
  const scope: readonly string[] = FIXTURE_SCOPES[proposal.feature];
  const paths = Object.keys(proposal.changes).sort();
  if (
    paths.length === 0 ||
    paths.length > scope.length ||
    paths.some((path) => !scope.includes(path))
  )
    return null;
  const files = { ...BASE_FILES };
  let diff = "";
  for (const path of paths as File[]) {
    const before = BASE_FILES[path];
    const after = proposal.changes[path];
    if (
      typeof after !== "string" ||
      after.length > 200 ||
      !/^[ -~]+\n$/.test(after) ||
      after === before
    )
      return null;
    files[path] = after;
    diff +=
      "diff --git a/" +
      path +
      " b/" +
      path +
      "\n--- a/" +
      path +
      "\n+++ b/" +
      path +
      "\n@@ -1 +1 @@\n-" +
      before +
      "+" +
      after;
  }
  if (Buffer.byteLength(diff) > 2048) return null;
  return { files, diff, paths, feature: proposal.feature, scope };
}

/** Handles data-only fixture changes. Does not execute a candidate program or mutate a checkout. */
export async function evaluateFixturePatch(
  proposal: unknown,
  pinnedBase: string,
  signal?: AbortSignal,
) {
  const candidate = fixtureCandidateFiles(proposal, pinnedBase);
  if (!candidate) return { status: "refused", reason: "patch-boundary" } as const;
  if (signal?.aborted) return { status: "refused", reason: "cancelled" } as const;
  const { files, diff, paths, feature, scope } = candidate;
  let base, updated, rollback;
  try {
    runtimeFeatures(files);
    base = await evaluate(BASE_FILES, feature);
    updated = await evaluate(files, feature);
    const reversed = { ...files };
    for (const path of paths as File[]) reversed[path] = BASE_FILES[path];
    rollback = await evaluate(reversed, feature);
  } catch {
    return { status: "refused", reason: "invalid-fixture-or-execution" } as const;
  }
  if (signal?.aborted) return { status: "refused", reason: "cancelled" } as const;
  // This is a synthetic revision identifier for fixture bytes, never a Git commit.
  const head = structuredDigest("platform-fixture-head/v1", { pinnedBase, files }).slice(7, 47);
  const current = {
    base: pinnedBase,
    head,
    oracle: base.oracle,
    environment: base.environment,
    policy: POLICY,
  };
  const packet = createReviewPacket({
    subject: {
      ...current,
      repository: "GeneratedArt/model",
      author: "fixture-provider",
      paths,
      baseTree: base.tree,
      headTree: updated.tree,
      patch: structuredDigest("fixture-diff/v1", diff),
    },
    scope,
    current,
    requirements: base.checks.map(({ id }) => id),
    regression: "feature",
    evidenceClass: "synthetic",
    runs: { base, candidate: updated, rollback },
  });
  return { status: "evaluated", provider: "deterministic-fixture", diff, packet } as const;
}

export const reproduceFixture = (feature: Feature, files: FixtureFiles = BASE_FILES) =>
  evaluate(files, feature);
