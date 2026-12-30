import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  judgeReferenceReplay,
  parseManifest,
  recipeDigest,
  serializeManifest,
  validateManifest,
} from "../src/index.ts";

const bytes = readFileSync(new URL("../fixtures/valid/frozen.json", import.meta.url), "utf8");
const manifest = parseManifest(bytes);
const digest = `sha256:${"a".repeat(64)}`;

test("v1 fixture bytes round-trip and unsupported downgrade fails closed", () => {
  assert.equal(serializeManifest(manifest), bytes);
  assert.throws(() => validateManifest({ ...manifest, schemaVersion: 0 }), {
    code: "unsupported_version",
  });
  const invalid = structuredClone(manifest);
  invalid.bundle.digest = digest;
  assert.throws(() => validateManifest(invalid), { code: "semantic_violation" });
});

test("audio-only output cannot fabricate v1 frame dimensions", () => {
  const invalid = structuredClone(manifest);
  invalid.outputs[0]!.mediaType = "audio/wav";
  assert.throws(() => validateManifest(invalid), /audio-only evidence/u);
});

test("CPU evidence cannot qualify a browser replay and requires an exact reference identity", () => {
  const cpu = structuredClone(manifest);
  cpu.runtime.pinnedEnvironment = null;
  cpu.runtime.renderer = { name: "creative-cpu-reference", revision: "v1", digest };
  const seen = {
    recipeDigest: recipeDigest(cpu),
    rendererDigest: digest,
    externalInputs: [],
    frames:
      cpu.reproducibility.class === "frozen"
        ? cpu.reproducibility.checkpoints.map((frame) => ({
            ...frame,
            changedPixelRatio: null,
          }))
        : [],
    traceDigest: null,
    states: [],
    invariants: [],
    variation: null,
  };
  assert.deepEqual(judgeReferenceReplay(cpu, seen), { outcome: "pass", reasons: [] });
  assert.deepEqual(judgeReferenceReplay(manifest, seen), {
    outcome: "inconclusive",
    reasons: ["reference_replay_not_applicable"],
  });
  assert.deepEqual(judgeReferenceReplay(cpu, { ...seen, rendererDigest: "unknown" }), {
    outcome: "fail",
    reasons: ["reference_renderer_differs"],
  });
  assert.equal(judgeReferenceReplay(cpu, { ...seen, externalInputs: ["network"] }).outcome, "fail");
});
