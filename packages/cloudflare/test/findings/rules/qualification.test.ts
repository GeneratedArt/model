import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { structuredDigest } from "@generatedart/contracts";
import { RULES } from "../../../src/findings/rules/index.ts";
import { qualifyPrivateDetections } from "../../../src/findings/rules/qualification.ts";
import type { Labelled } from "../../../src/qualification/bench/detection.ts";
import { DEVELOPMENT_CASES } from "./cases.ts";

const source = { projectKey: "atlas", revision: "a".repeat(40), author: "human:fixture-reviewer" };
const [rule] = RULES.rules.map(({ id }) => id);
assert.ok(rule);
const positive = { id: "fixture-0", rules: [rule] };
const labels = Array.from({ length: 100 }, (_, i) =>
  i === 0 ? positive : { id: `fixture-${String(i)}`, rules: [] },
);

function fixture(t: TestContext, cases: readonly Labelled[]) {
  const folder = mkdtempSync(join(tmpdir(), "cf-synthetic-labels-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const path = join(folder, "labels.json");
  const manifest = { schemaVersion: 1, ...source, ruleSet: RULES.version, cases };
  const write = (value: object) => {
    writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
    return structuredDigest("cloudflare/security-labels/v1", value);
  };
  const pin = { ...source, digest: write(manifest) };
  const developmentIds = new Set(DEVELOPMENT_CASES.map(({ id }) => id));
  return {
    options: { path, pin, candidateAuthor: "agent:candidate", developmentIds, results: cases },
    write,
    manifest,
  };
}

test("frozen labels expose only the existing aggregate measurements", (t) => {
  const { options } = fixture(t, labels);
  const score = qualifyPrivateDetections(options);
  assert.equal(score.qualified, true, "the synthetic fixture exercises the gate");
  assert.deepEqual(
    [score.cases, score.recall.denominator, score.falsePositives.denominator],
    [100, 1, 100],
  );
  assert.deepEqual([score.recall.threshold, score.falsePositives.threshold], [0.95, 0.05]);
  const serialized = JSON.stringify(score);
  for (const privateValue of [positive.id, source.author, options.path, rule, options.pin.digest])
    assert.equal(serialized.includes(privateValue), false);
  assert.equal(qualifyPrivateDetections({ ...options, results: labels.slice(1) }).qualified, false);
  assert.equal(
    qualifyPrivateDetections({ ...options, results: labels.slice(0, -1) }).qualified,
    false,
  );
  const absent = qualifyPrivateDetections({ ...options, path: null });
  assert.equal(absent.qualified, false);
  assert.deepEqual([absent.recall.met, absent.falsePositives.met], [null, null]);
});

test("an all-clean cohort cannot establish recall", (t) => {
  const cases = labels.map(({ id }) => ({ id, rules: [] }));
  const { options } = fixture(t, cases);
  const score = qualifyPrivateDetections(options);
  assert.deepEqual(
    [score.recall.met, score.falsePositives.met, score.qualified],
    [null, true, false],
  );
});

test("forged, overlapping, public and surplus label data is refused without details", (t) => {
  const { manifest, options, write } = fixture(t, labels);
  const invalid = /private detection evidence is invalid/u;
  assert.throws(
    () => qualifyPrivateDetections({ ...options, path: import.meta.filename }),
    invalid,
  );
  assert.throws(() => qualifyPrivateDetections({ ...options, path: "relative.json" }), invalid);
  chmodSync(options.path, 0o644);
  assert.throws(() => qualifyPrivateDetections(options), invalid);
  chmodSync(options.path, 0o600);
  assert.throws(
    () => qualifyPrivateDetections({ ...options, candidateAuthor: source.author }),
    invalid,
  );
  for (const changed of [
    { ...manifest, projectKey: "outside" },
    { ...manifest, revision: "b".repeat(40) },
    { ...manifest, ruleSet: options.pin.digest },
    { ...manifest, extra: true },
    { ...manifest, cases: [...labels, positive] },
    { ...manifest, cases: [{ ...positive, rules: [rule, rule] }] },
    { ...manifest, cases: [{ ...positive, rules: ["cf.unknown"] }] },
    { ...manifest, cases: [{ ...positive, id: [...options.developmentIds][0] }] },
  ]) {
    const digest = write(changed);
    assert.throws(
      () => qualifyPrivateDetections({ ...options, pin: { ...options.pin, digest } }),
      invalid,
    );
  }
  write({ ...manifest, cases: labels.slice(1) });
  assert.throws(() => qualifyPrivateDetections(options), invalid);
});
