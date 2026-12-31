import { canonicalize, structuredDigest } from "../../../packages/contracts/src/index.ts";
import {
  clientRequest,
  CONTRACT,
  createPlatformTwin,
  type Features,
} from "../../../labs/platform-twin/src/index.ts";
import {
  createReviewPacket,
  REVISION,
  type Check,
  type Observation,
} from "../../review/src/index.ts";

type File =
  "worker/routes.json" | "data/schema.json" | "client/contract.json" | "queue/contract.json";
export type Feature = "preview-field" | "queue-recovery";
export type FixtureFiles = Readonly<Record<File, string>>;
export const BASE_FILES: FixtureFiles = Object.freeze({
  "worker/routes.json": '{"preview":false,"retry":false}\n',
  "data/schema.json": '{"preview":false}\n',
  "client/contract.json": '{"preview":false}\n',
  "queue/contract.json": '{"retry":false}\n',
});
const SCOPES = {
  "preview-field": ["worker/routes.json", "data/schema.json", "client/contract.json"],
  "queue-recovery": ["worker/routes.json", "queue/contract.json"],
} as const;
const ORACLE = structuredDigest("platform-oracle/v1", {
  contract: CONTRACT,
  suite: "cross-layer/v1",
});
const ENVIRONMENT = structuredDigest("platform-environment/v1", {
  contract: CONTRACT,
  node: process.version,
  modules: process.versions.modules,
  sqlite: process.versions["sqlite"] ?? "unknown",
});
const POLICY = structuredDigest("platform-patch-policy/v1", { maxBytes: 2048, scopes: SCOPES });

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
      : {
          "worker/routes.json": '{"preview":false,"retry":true}\n',
          "queue/contract.json": '{"retry":true}\n',
        };
  return {
    schema: "generatedart.fixture-patch/v1",
    repository: "GeneratedArt/model",
    base,
    feature,
    changes,
  };
}

const checkValue = (text: string, keys: readonly string[]): Record<string, boolean> => {
  const value = JSON.parse(text) as Record<string, unknown> | null;
  if (
    !value ||
    Array.isArray(value) ||
    typeof value !== "object" ||
    Object.keys(value).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(value, key) && typeof value[key] === "boolean") ||
    text !== canonicalize(value) + "\n"
  )
    throw new Error("malformed fixture file");
  return value as Record<string, boolean>;
};

function runtimeFeatures(files: FixtureFiles): { features: Features; compatible: boolean } {
  const worker = checkValue(files["worker/routes.json"], ["preview", "retry"]);
  const data = checkValue(files["data/schema.json"], ["preview"]);
  const client = checkValue(files["client/contract.json"], ["preview"]);
  const queue = checkValue(files["queue/contract.json"], ["retry"]);
  const preview = worker["preview"] === true;
  const retry = worker["retry"] === true;
  return {
    features: { preview, retry },
    compatible:
      data["preview"] === preview && client["preview"] === preview && queue["retry"] === retry,
  };
}

const record = (id: string, passed: boolean, observed: unknown): Check => ({
  id,
  verdict: passed ? "pass" : "fail",
  artifact: structuredDigest("platform-cross-layer-check/v1", { id, observed }),
});

async function evaluate(files: FixtureFiles, feature: Feature): Promise<Observation> {
  const { features, compatible } = runtimeFeatures(files);
  const target = createPlatformTwin(features);
  const checks: Check[] = [];
  try {
    const old = await target.request("artist-a", clientRequest("old-client", "PUT"));
    const oldRead = await target.request("artist-a", clientRequest("old-client", "GET"));
    const oldBody: unknown = await oldRead.json();
    checks.push(
      record(
        "old-client",
        old.status === 201 &&
          oldRead.status === 200 &&
          canonicalize(oldBody) === '{"id":"old-client","release":1}',
        [old.status, oldRead.status, oldBody],
      ),
    );
    const otherOwner = await target.request("artist-b", clientRequest("old-client", "GET"));
    const otherBody: unknown = await otherOwner.json();
    checks.push(
      record(
        "other-owner",
        otherOwner.status === 404 && canonicalize(otherBody) === '{"error":"unavailable"}',
        [otherOwner.status, otherBody],
      ),
    );
    checks.push(record("layer-agreement", compatible, compatible));

    if (feature === "preview-field") {
      const created = await target.request(
        "artist-a",
        clientRequest("preview-study", "PUT", "cyan rings"),
      );
      const read = await target.request("artist-a", clientRequest("preview-study", "GET"));
      const body: unknown = await read.json();
      checks.push(
        record(
          "feature",
          created.status === 201 &&
            read.status === 200 &&
            canonicalize(body) === '{"id":"preview-study","preview":"cyan rings","release":1}',
          [created.status, read.status, body],
        ),
      );
      target.rollbackPreview();
      const reverted = await target.request("artist-a", clientRequest("old-client", "GET"));
      const afterRollback: unknown = await reverted.json();
      checks.push(
        record(
          "old-client-after-reversal",
          reverted.status === 200 && canonicalize(afterRollback) === canonicalize(oldBody),
          [reverted.status, afterRollback],
        ),
      );
    } else {
      const message = target.enqueue("artist-a", "old-client") ?? "missing";
      const error = target.deliver(message, true);
      const early = target.deliver(message);
      target.advance(2);
      const retry = target.deliver(message);
      const read = await target.request(
        "artist-a",
        clientRequest("old-client", "GET", undefined, true),
      );
      const body: unknown = await read.json();
      checks.push(
        record(
          "feature",
          error === "retry" &&
            early === "not-due" &&
            retry === "completed" &&
            read.status === 200 &&
            canonicalize(body) === '{"id":"old-client","object":"synthetic-master-1","release":1}',
          [error, early, retry, read.status, body, target.audit()],
        ),
      );
      checks.push(
        record(
          "other-owner-after-retry",
          (await target.request("artist-b", clientRequest("old-client", "GET", undefined, true)))
            .status === 404,
          target.inspect().pieces.map(({ owner }) => owner),
        ),
      );
    }
  } finally {
    target.close();
  }
  return {
    tree: structuredDigest("platform-fixture-tree/v1", files),
    oracle: ORACLE,
    environment: ENVIRONMENT,
    checks,
  };
}

function candidateFiles(value: unknown, pinned: string) {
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
    !Object.hasOwn(SCOPES, raw["feature"]) ||
    !raw["changes"] ||
    typeof raw["changes"] !== "object" ||
    Object.getPrototypeOf(raw["changes"]) !== Object.prototype
  )
    return null;
  const proposal = value as FixturePatch;
  const scope: readonly string[] = SCOPES[proposal.feature];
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
  const candidate = candidateFiles(proposal, pinnedBase);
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
    oracle: ORACLE,
    environment: ENVIRONMENT,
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
