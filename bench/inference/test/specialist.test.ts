import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "@generatedart/contracts";
import type { GatewayResult } from "@generatedart/gateway";
import {
  specialistTask,
  type SpecialistFixture,
  type SpecialistObservation,
} from "../src/specialist.ts";

test("creative code and repair decisions require independent evidence bound to the exact output", () => {
  const fixture: SpecialistFixture = {
    fixtureDigest: sha256("held-out-case"),
    rubricDigest: sha256("held-out-rubric"),
    input: {
      operation: "generate",
      messages: [{ role: "user", content: "Repair the loop without changing its palette." }],
    },
  };
  const result = {
    evidenceClass: "synthetic",
    output: { kind: "text", finish: "stop", text: "original fixture repair", proposedCalls: [] },
  } as const satisfies Pick<GatewayResult, "evidenceClass" | "output">;
  let record: SpecialistObservation = {
    fixtureDigest: fixture.fixtureDigest,
    rubricDigest: fixture.rubricDigest,
    outputDigest: sha256(result.output.text),
    evidenceClass: "synthetic",
    accepted: true,
    criticalFailure: false,
    codeValid: true,
    intentFidelity: 0.9,
  };
  const task = specialistTask(fixture, () => record, { requiresCode: true, minimumFidelity: 0.8 });
  assert.equal(task.accept(result), true);
  const original = record;
  for (const change of [
    { outputDigest: sha256("an unrelated repair") },
    { codeValid: null },
    { intentFidelity: 0.7 },
    { evidenceClass: "observed" as const },
    { criticalFailure: true },
  ]) {
    record = { ...original, ...change };
    assert.equal(task.accept(result), false);
  }
});
