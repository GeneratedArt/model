import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256, structuredDigest } from "@generatedart/contracts";
import { cohortDigest, score, scoreVerified } from "../src/index.ts";
import { CONTROLS, type VerificationContext } from "../src/evidence.ts";
import { author, cohort, identity, lineage, memory, reviewer } from "./support.ts";

function fixture() {
  const data = cohort();
  const store = memory();
  const split = {
    schema: "generatedart.lineage-split/v1",
    cohort: data.submission.cohort,
    development: [lineage("public")],
    holdout: data.holdout,
  };
  const freeze = {
    schema: "generatedart.frozen-cohort/v1",
    evidenceClass: "synthetic",
    partition: "holdout",
    cohort: data.submission.cohort,
    identity,
    writer: author,
    reviewer,
    rubric: data.manifest.rubric,
    split: store.add(split),
    expiresAt: 100,
  };
  const artifact = store.add({ schema: "fixture-result/v1", available: true });
  const controlReceipts = Object.fromEntries(
    CONTROLS.map((control) => [
      control,
      store.add({
        schema: "generatedart.checked-control/v1",
        cohort: data.submission.cohort,
        control,
        identity,
        submission: structuredDigest("verified-submission/v1", data.normalized),
        state: "pass",
        evidenceClass: "synthetic",
        reviewer,
        artifact,
      }),
    ]),
  ) as VerificationContext["controlReceipts"];
  const host = {
    store,
    expectedFreeze: store.add(freeze),
    identity,
    reviewer,
    now: 50,
    controlReceipts,
  };
  return { ...data, host, store, split, freeze, artifact };
}
test("verified scoring preserves PR #197 thresholds and refuses promotion", () => {
  const f = fixture();
  const result = scoreVerified(f.manifest, f.submission, f.host);
  assert.equal(result.status, "verified");
  assert.deepEqual(result.report, score(f.manifest, f.normalized));
  assert.equal(result.promotionAuthorized, false);
});
test("a substituted but numerically self-consistent manifest cannot replace the freeze", () => {
  const f = fixture();
  const swapped = { ...f.manifest, rubric: sha256("unapproved rubric") };
  const related = { ...f.normalized, cohort: cohortDigest(swapped) };
  assert.equal(score(swapped, related).thresholdsMet, true);
  assert.equal(scoreVerified(swapped, related, f.host).status, "blocked");
  assert.equal(
    scoreVerified({ ...f.manifest, evidenceClass: "observed" }, f.submission, f.host).status,
    "blocked",
  );
  assert.equal(
    scoreVerified(f.manifest, f.submission, {
      ...f.host,
      identity: { ...identity, head: "d".repeat(40) },
    }).status,
    "blocked",
  );
});
test("forged green controls, changed outcomes, revoked artifact and stale approval are blocked", () => {
  const f = fixture();
  assert.equal(
    scoreVerified(f.manifest, f.normalized, {
      ...f.host,
      controlReceipts: { ...f.host.controlReceipts, toolchain: sha256("false-green") },
    }).status,
    "blocked",
  );
  const results = [...f.submission.results];
  results.reverse();
  assert.equal(scoreVerified(f.manifest, { ...f.submission, results }, f.host).status, "blocked");
  f.store.revoked.add(f.artifact);
  assert.equal(scoreVerified(f.manifest, f.submission, f.host).status, "blocked");
  assert.equal(scoreVerified(f.manifest, f.submission, { ...f.host, now: 100 }).status, "blocked");
});
test("source, artist, seed and derivative leaks fail even with a frozen digest", () => {
  const f = fixture();
  for (const axis of [
    "sourceFamily",
    "artistFamily",
    "seedFamily",
    "derivativeFamily",
    "lineage",
    "id",
  ] as const) {
    const hidden = f.holdout[0];
    assert.ok(hidden);
    const leaked = { ...lineage("different"), [axis]: hidden[axis] };
    const freeze = { ...f.freeze, split: f.store.add({ ...f.split, development: [leaked] }) };
    const result = scoreVerified(f.manifest, f.submission, {
      ...f.host,
      expectedFreeze: f.store.add(freeze),
    });
    assert.equal(result.status, "blocked");
    assert.equal(result.reason, "lineage-overlap-or-mismatch");
  }
});
