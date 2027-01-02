import { readFileSync } from "node:fs";
import { canonicalize, sha256, structuredDigest } from "../../../packages/contracts/src/index.ts";
import { renderFraming } from "../../../labs/platform-twin/src/framing.ts";
import {
  clientRequest,
  CONTRACT,
  createPlatformTwin,
  type Features,
} from "../../../labs/platform-twin/src/index.ts";
import type { Check, Observation } from "../../review/src/index.ts";
import type { Feature, FixtureFiles } from "./index.ts";

// The oracle and its fixture implementations are read from the trusted source checkout.
const ORACLE = structuredDigest("platform-oracle/v2", {
  contract: CONTRACT,
  sources: [
    "./oracle.ts",
    "../../../labs/platform-twin/src/index.ts",
    "../../../labs/platform-twin/src/framing.ts",
    "../../../labs/concept-images/src/composition.ts",
  ].map((path) => sha256(readFileSync(new URL(path, import.meta.url)))),
});
const ENVIRONMENT = structuredDigest("platform-environment/v1", {
  contract: CONTRACT,
  node: process.version,
  modules: process.versions.modules,
  sqlite: process.versions["sqlite"] ?? "unknown",
});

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

export function runtimeFeatures(files: FixtureFiles) {
  const worker = checkValue(files["worker/routes.json"], ["preview", "retry"]);
  const data = checkValue(files["data/schema.json"], ["preview"]);
  const client = checkValue(files["client/contract.json"], ["preview"]);
  const queue = checkValue(files["queue/contract.json"], ["retry"]);
  const renderer = checkValue(files["renderer/framing.json"], ["inset"]);
  const preview = worker["preview"] === true;
  const retry = worker["retry"] === true;
  return {
    features: {
      preview,
      retry,
      schemaPreview: data["preview"] === true,
      queueRetry: queue["retry"] === true,
    } satisfies Features,
    clientPreview: client["preview"] === true,
    inset: renderer["inset"] === true,
    compatible:
      data["preview"] === preview && client["preview"] === preview && queue["retry"] === retry,
  };
}

const record = (id: string, passed: boolean, observed: unknown): Check => ({
  id,
  verdict: passed ? "pass" : "fail",
  artifact: structuredDigest("platform-cross-layer-check/v1", { id, observed }),
});

export async function evaluate(files: FixtureFiles, feature: Feature): Promise<Observation> {
  const { features, compatible, inset, clientPreview } = runtimeFeatures(files);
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
        clientRequest("preview-study", "PUT", clientPreview ? "cyan rings" : undefined),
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
    } else if (feature === "queue-recovery") {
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
    } else {
      const proof = renderFraming(inset);
      checks.push(record("feature", proof.bounds.join() === "8,8,24,24", proof));
      checks.push(record("ground-colour", proof.corner.join() === "18,34,51", proof.corner));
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
