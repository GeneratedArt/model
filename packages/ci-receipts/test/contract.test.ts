import assert from "node:assert/strict";
import { test } from "node:test";
import { validateRecord } from "@generatedart/contracts";
import { collect, Reject, toReceipt, type ReceiptFacts } from "../src/index.ts";
import { artifact, deps, provider, T0, want } from "./helpers.ts";

const facts: ReceiptFacts = {
  project: "synthetic",
  classification: "internal",
  policyVersion: "policy-0",
  producer: "ci-receipt-collector",
  runner: "runner-1",
  evidenceClass: "synthetic",
  now: T0 + 90_000,
};
const run = async (tap?: string, expectation = want) => {
  const bytes =
    tap === undefined
      ? artifact()
      : artifact([{ path: "unit.tap", data: tap, format: "tap" }], {
          advisory: expectation.advisory,
        });
  const d = deps(bytes);
  const got = await collect(expectation, provider(bytes), d);
  return { p: provider(bytes), rows: d.store.observations(got.runKey) };
};

test("a verified job becomes a valid receipt with stable check IDs", async () => {
  const { p, rows } = await run();
  assert.ok(rows);
  const ids = rows.map((r) => r.assertionId);
  const r = toReceipt(want, p, ids, rows, facts);
  assert.deepEqual(validateRecord(r), r);
  assert.deepEqual([r.outcome, r.reasonCode, r.attempt], ["pass", null, 2]);
  assert.equal(r.subject.revision, want.testedSha);
  assert.equal(r.patchDigest, want.patchDigest);
  assert.equal(r.actor.id, "runner-1");
  assert.deepEqual(r.provenance.derivedFrom, [rows[0]?.artifactDigest]);
  assert.deepEqual(
    r.checks.map((c) => c.id),
    [...ids].sort(),
  );

  const failed = await run("TAP version 13\nok 1 - adds\nnot ok 2 - subtracts\n1..2\n");
  const f = toReceipt(want, failed.p, ids, failed.rows, facts);
  assert.deepEqual([f.outcome, f.reasonCode], ["fail", "check_failed"]);
  assert.deepEqual(
    f.checks.map((c) => c.id),
    r.checks.map((c) => c.id),
  );
});

test("a green conclusion without proof never becomes a pass", async () => {
  const { p, rows } = await run();
  assert.equal(p.run.conclusion, "success");
  const ids = rows?.map((r) => r.assertionId) ?? [];
  const outcome = (required: string[], got: typeof rows, w = want) =>
    toReceipt(w, p, required, got, facts).outcome;
  assert.equal(outcome(ids, null), "missing");
  assert.equal(outcome([], rows), "incomplete", "no inventory");
  assert.equal(outcome([...ids, want.patchDigest], rows), "incomplete", "one check is absent");
  const red = { ...p, run: { ...p.run, conclusion: "failure" } };
  const disputed = toReceipt(want, red, ids, rows, facts);
  assert.deepEqual([disputed.outcome, disputed.reasonCode], ["incomplete", "conclusion_disagrees"]);
  const skipped = await run("TAP version 13\nok 1 - adds # SKIP\nok 2 - subtracts\n1..2\n");
  assert.equal(toReceipt(want, skipped.p, ids, skipped.rows, facts).outcome, "incomplete");
  assert.throws(() => outcome(ids, skipped.rows), /PRODUCER_BINDING_MISMATCH/);
  const soft = { ...want, advisory: true };
  const advisory = await run("TAP version 13\nok 1 - adds\nok 2 - subtracts\n1..2\n", soft);
  assert.equal(toReceipt(soft, advisory.p, ids, advisory.rows, facts).outcome, "advisory");
});

test("a receipt cannot be made for another run or before the job ended", async () => {
  const { p, rows } = await run();
  assert.throws(() => toReceipt({ ...want, runId: 5 }, p, [], rows, facts), Reject);
  assert.throws(() => toReceipt(want, p, [], rows, { ...facts, now: T0 }), /createdAt/);
});

test("a synthetic binding and its observations cannot be exported as observed", async () => {
  const { p, rows } = await run();
  assert.throws(
    () => toReceipt(want, p, [], rows, { ...facts, evidenceClass: "observed" }),
    /PRODUCER_BINDING_MISMATCH/,
  );
});
