import assert from "node:assert/strict";
import { test } from "node:test";
import { reconcile, appendEntry, verifyLedger, type ReadinessInput } from "../src/index.ts";
import { author, identity, memory, reviewer } from "../../protocol/test/support.ts";

const base = {
  issue: 177,
  session: "s6",
  target: identity,
  deprecated: false,
  revisionObservedAt: 10,
  pull: {
    ...identity,
    number: 173,
    phase: "merged",
    prerequisite: null,
    author,
    permission: "offline",
  },
  criteria: [{ id: "evaluation", receipt: null }],
  review: null,
} satisfies ReadinessInput;

test("merged implementation, blocked evaluations and unsupported hardware remain distinct", () => {
  const store = memory();
  const host = {
    store,
    now: 50,
    independentReviewers: new Set([reviewer]),
    mergedPrerequisites: new Set<string>(),
  };
  assert.equal(reconcile(base, host).status, "implemented");
  assert.equal(
    reconcile({ ...base, pull: { ...base.pull, prerequisite: "d".repeat(40) } }, host).status,
    "blocked",
  );
  assert.equal(
    reconcile({ ...base, pull: { ...base.pull, permission: "unauthorized" } }, host).status,
    "blocked",
  );
  const artifact = store.add({ output: "fixture" });
  const check = {
    schema: "generatedart.readiness-check/v1",
    issue: base.issue,
    session: base.session,
    revision: identity,
    criteria: "evaluation",
    toolchain: identity.toolchain,
    state: "fail",
    evidenceClass: "synthetic",
    artifact,
  };
  const blocked = reconcile(
    { ...base, criteria: [{ id: "evaluation", receipt: store.add(check) }] },
    host,
  );
  assert.equal(blocked.status, "blocked");
  const unknown = reconcile(
    {
      ...base,
      criteria: [
        {
          id: "evaluation",
          receipt: store.add({ ...check, state: "unsupported", artifact: null }),
        },
      ],
    },
    host,
  );
  assert.equal(unknown.results[0]?.state, "unsupported");
});
test("checks and reviewers bind the exact current criteria, tree and author", () => {
  const store = memory();
  const host = {
    store,
    now: 50,
    independentReviewers: new Set([reviewer]),
    mergedPrerequisites: new Set<string>(),
  };
  const artifact = store.add({ type: "fixture for observed branch" });
  const receipt = store.add({
    schema: "generatedart.readiness-check/v1",
    issue: base.issue,
    session: base.session,
    revision: identity,
    toolchain: identity.toolchain,
    criteria: "evaluation",
    state: "pass",
    evidenceClass: "observed",
    artifact,
  });
  const current = { ...base, criteria: [{ id: "evaluation", receipt }] };
  const row = {
    schema: "generatedart.readiness-review/v1",
    issue: base.issue,
    session: base.session,
    reviewer,
    author,
    revision: identity,
    criteriaDigest: reconcile(current, host).criteriaDigest,
    reviewedAt: 12,
    disposition: "accepted",
  };
  const reviewed = reconcile({ ...current, review: store.add(row) }, host);
  assert.equal(reviewed.status, "qualified");
  const closed = reconcile(
    { ...current, pull: { ...base.pull, phase: "closed" }, review: store.add(row) },
    host,
  );
  assert.equal(closed.status, "blocked");
  assert.ok(closed.blockers.includes("closed-without-merge"));
  const wrongIssue = reconcile({ ...current, issue: 178, review: store.add(row) }, host);
  assert.equal(wrongIssue.status, "implemented");
  assert.equal(wrongIssue.results[0]?.state, "missing");
  const wrongSession = reconcile({ ...current, session: "s1", review: store.add(row) }, host);
  assert.equal(wrongSession.status, "implemented");
  assert.equal(wrongSession.review, null);
  assert.equal(reviewed.promotionAuthorized, false);
  for (const different of [
    { ...row, reviewer: author },
    { ...row, reviewedAt: 9 },
    { ...row, revision: { ...identity, tree: "e".repeat(40) } },
  ])
    assert.equal(
      reconcile({ ...current, review: store.add(different) }, host).status,
      "implemented",
    );
});
test("anchored ledger detects rewriting, truncation and duplicate immutable entries", () => {
  const store = memory();
  const prior = appendEntry(null, store.add({ state: "historical" }));
  const current = appendEntry(prior, store.add({ state: "current" }));
  assert.equal(verifyLedger([prior, current], current.digest), true);
  assert.equal(verifyLedger([prior], current.digest), false);
  assert.equal(verifyLedger([{ ...prior, ordinal: 7 }, current], current.digest), false);
  const duplicate = appendEntry(current, prior.record);
  assert.equal(verifyLedger([prior, current, duplicate], duplicate.digest), false);
});
