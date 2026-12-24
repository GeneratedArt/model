import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
  admit,
  DOCUMENTED_POLICY,
  type Evidence,
  EvidenceError,
  IMPLEMENTED_POLICY,
  type Observation,
  parseEvidence,
  type ReleaseQuery,
  STEPS,
  type StepName,
  traceDigest,
  traceRelease,
} from "../src/index.ts";

const complete = parseEvidence(
  JSON.parse(
    fs.readFileSync(path.join(import.meta.dirname, "../fixtures/complete-release.json"), "utf8"),
  ),
);
const query: ReleaseQuery = {
  repository: { id: 4242, fullName: "SyntheticOrg/art-waves" },
  tag: "v1.0.0",
  artist: "artist-a",
  curators: ["curator-1", "curator-2", "curator-3", "curator-4", "curator-5"],
  policy: DOCUMENTED_POLICY,
};
const OTHER = "f".repeat(40);
const OTHER_CID = "QmbFMke1KXqnYyBBWxB74N4c5SBnJMVAiMNRcGu6x1AwQH";

type Kind = Observation["kind"];
const without = (...kinds: Kind[]): Evidence[] =>
  complete.filter((e) => !kinds.includes(e.observation.kind));
/** Replaces fields of every observation of one kind. */
const change = (kind: Kind, over: object): Evidence[] =>
  complete.map((e) =>
    e.observation.kind === kind ? { ...e, observation: { ...e.observation, ...over } } : e,
  );
const snapshot = (id: string, at: string, observation: Observation): Evidence => ({
  id,
  channel: "snapshot",
  signature: "not_applicable",
  evidenceClass: "synthetic",
  repository: query.repository,
  at,
  observation,
});
const LATE = "2026-02-01T00:00:00.000Z";
const find = <K extends Kind>(kind: K): Extract<Observation, { kind: K }> => {
  const found = complete.findLast((e) => e.observation.kind === kind);
  assert.ok(found);
  return found.observation as Extract<Observation, { kind: K }>;
};

/** Steps that are not satisfied, as `step:state:reasons`. */
const problems = (evidence: Evidence[], over: Partial<ReleaseQuery> = {}): string[] => {
  const { steps } = traceRelease({ ...query, ...over }, evidence);
  return STEPS.filter((s: StepName) => steps[s].state !== "satisfied").map(
    (s) => `${s}:${steps[s].state}:${steps[s].reasons.join(",")}`,
  );
};

test("a complete release is verified and labelled synthetic", () => {
  const trace = traceRelease(query, complete);
  assert.deepEqual(problems(complete), []);
  assert.equal(trace.verdict, "verified");
  assert.equal(trace.evidenceClass, "synthetic");
  assert.equal(traceDigest(trace), trace.digest);
  assert.notEqual(traceDigest({ ...trace, tag: "v2.0.0" }), trace.digest);
  assert.ok(STEPS.every((s) => trace.steps[s].evidence.length > 0));
});

test("the result does not depend on arrival order or on repeats", () => {
  const { digest, duplicates } = traceRelease(query, complete);
  assert.deepEqual(duplicates, []);
  assert.equal(traceRelease(query, complete.toReversed()).digest, digest);
  const repeated = traceRelease(query, [...complete, ...complete]);
  assert.equal(repeated.verdict, "verified");
  assert.equal(repeated.duplicates.length, complete.length);
  const redelivered = complete.map((e) => ({ ...e, id: `${e.id}-again` }));
  const again = traceRelease(query, [...complete, ...redelivered]);
  assert.deepEqual(again.steps, traceRelease(query, complete).steps);
});

test("each absent kind of evidence is missing, never failed, and blocks verification", () => {
  const cases: [Kind, StepName][] = [
    ["application", "onboarding"],
    ["repository", "repository"],
    ["codeowners", "codeowners"],
    ["protection", "protection"],
    ["review", "review"],
    ["check", "validation"],
    ["tree", "source"],
    ["tag", "tag"],
    ["release", "release"],
    ["pin", "pin"],
    ["publish", "publish"],
  ];
  for (const [kind, name] of cases) {
    const trace = traceRelease(query, without(kind));
    assert.equal(trace.steps[name].state, "missing", kind);
    assert.equal(trace.verdict, "incomplete", kind);
  }
});

test("a pull request event alone proves nothing about a release", () => {
  const trace = traceRelease(
    query,
    complete.filter((e) => e.observation.kind === "pull_request"),
  );
  assert.equal(trace.verdict, "incomplete");
  assert.ok(STEPS.every((s) => trace.steps[s].state === "missing"));
});

test("a moved or deleted tag blocks", () => {
  const moved = snapshot("t", LATE, { kind: "tag", tag: "v1.0.0", commit: OTHER });
  assert.equal(traceRelease(query, [...complete, moved]).verdict, "blocked");
  assert.ok(problems([...complete, moved]).includes("tag:failed:tag_moved"));
  const gone = snapshot("t", LATE, { kind: "tag", tag: "v1.0.0", commit: null });
  assert.deepEqual(problems([...complete, gone]), ["tag:failed:tag_deleted"]);
});

test("a tag outside the reviewed merge, or merged content that changed, blocks", () => {
  assert.ok(
    problems(change("tag", { commit: OTHER })).includes("source:failed:tag_not_on_reviewed_merge"),
  );
  const { mergeCommit } = find("pull_request");
  const trees = complete.map((e): Evidence =>
    e.observation.kind === "tree" && e.observation.commit === mergeCommit
      ? { ...e, observation: { ...e.observation, tree: OTHER } }
      : e,
  );
  assert.deepEqual(problems(trees), ["source:failed:merged_content_differs"]);
});

test("a bare repository blocks", () => {
  assert.deepEqual(problems(change("repository", { origin: "bare" })), [
    "repository:failed:bare_repository",
  ]);
});

test("validation must be the right workflow, on the approved head, finished and successful", () => {
  assert.deepEqual(problems(change("check", { conclusion: "skipped" })), [
    "validation:failed:check_skipped",
  ]);
  assert.deepEqual(problems(change("check", { conclusion: "failure" })), [
    "validation:failed:check_not_successful",
  ]);
  assert.deepEqual(problems(change("check", { conclusion: null })), [
    "validation:missing:check_unfinished",
  ]);
  assert.deepEqual(problems(change("check", { head: OTHER })), [
    "protection:failed:required_check_not_successful",
    "validation:missing:check_on_other_commit",
  ]);
  assert.deepEqual(problems(change("check", { workflow: "other" })), [
    "validation:missing:check_absent",
  ]);
  const rerun = snapshot("c", LATE, { ...find("check"), conclusion: "failure" });
  assert.deepEqual(problems([...complete, rerun]), ["validation:failed:check_not_successful"]);
  const tie = { ...rerun, at: complete.find((e) => e.observation.kind === "check")?.at ?? "" };
  assert.deepEqual(problems([...complete, tie]), ["validation:failed:check_not_successful"]);
});

const HEAD = find("check").head;
/** The fixture merges at 09:00. */
const at = (hour: string): string => `2026-01-01T${hour}:00.000Z`;
const shift = (kind: Kind, time: string): Evidence[] =>
  complete.map((e) => (e.observation.kind === kind ? { ...e, at: time } : e));

test("another job of the validation workflow can neither hide a failure nor stand in for it", () => {
  const upload = (conclusion: string | null): Evidence =>
    snapshot("u", at("06:30"), { ...find("check"), name: "upload-report", conclusion });
  const failed = change("check", { conclusion: "failure" });
  assert.deepEqual(problems([...failed, upload("success")]), [
    "validation:failed:check_not_successful",
  ]);
  assert.deepEqual(problems([...complete, upload("failure")]), [
    "validation:failed:check_not_successful",
  ]);
  assert.deepEqual(problems([...complete, upload(null)]), ["validation:missing:check_unfinished"]);
  assert.deepEqual(problems([...complete, upload("success")]), []);
  assert.ok(
    problems([...without("check"), upload("success")]).includes(
      "validation:missing:validation_job_absent",
    ),
  );
});

test("branch protection has to require review, code owners and the validating job", () => {
  const cases: [object, string][] = [
    [{ requiredChecks: [] }, "no_required_check"],
    [{ requiredApprovals: 0 }, "no_required_review"],
    [{ codeOwnerReviews: false }, "code_owner_review_optional"],
  ];
  for (const [over, reason] of cases) {
    assert.deepEqual(problems(change("protection", over)), [`protection:failed:${reason}`]);
  }
  const lint = snapshot("l", at("06:00"), {
    kind: "check",
    workflow: "lint",
    name: "lint",
    head: HEAD,
    conclusion: "success",
  });
  assert.deepEqual(problems([...change("protection", { requiredChecks: ["lint"] }), lint]), [
    "protection:failed:validation_not_required",
  ]);
  assert.deepEqual(problems(change("codeowners", { curatorsOwnWorkflows: false })), [
    "codeowners:failed:workflows_not_curator_owned",
  ]);
  // Two readings at one instant: the worse one decides, whichever ID sorts last.
  for (const id of ["a", "z"]) {
    const tie = snapshot(id, at("04:00"), { ...find("protection"), requiredApprovals: 0 });
    assert.deepEqual(problems([...complete, tie]), ["protection:failed:no_required_review"]);
    const open = snapshot(id, at("03:00"), { kind: "codeowners", curatorsOwnWorkflows: false });
    assert.deepEqual(problems([...complete, open]), [
      "codeowners:failed:workflows_not_curator_owned",
    ]);
  }
});

test("a review or check has to be in force when the change is merged", () => {
  assert.deepEqual(problems(shift("review", LATE)), [
    "review:failed:approvals_insufficient,review_after_merge",
  ]);
  assert.deepEqual(problems(shift("check", LATE)), ["validation:failed:check_after_merge"]);
  assert.deepEqual(problems(shift("review", at("09:00"))), []);
  assert.deepEqual(problems(shift("check", at("09:00"))), []);
  const redone = [
    ...change("check", { conclusion: "failure" }),
    snapshot("c", LATE, find("check")),
  ];
  assert.deepEqual(problems(redone), ["validation:failed:check_after_merge"]);
  // Repeating a good result later takes nothing away.
  const approval = snapshot("r", LATE, find("review"));
  assert.deepEqual(problems([...complete, approval, snapshot("c", LATE, find("check"))]), []);
  // Nor does reading the merged pull request again move the merge.
  const reread = snapshot("m", LATE, find("pull_request"));
  assert.deepEqual(problems([...shift("check", at("10:00")), reread]), [
    "validation:failed:check_after_merge",
  ]);
  const withdrawn = snapshot("w", at("08:30"), { ...find("review"), state: "changes_requested" });
  assert.equal(approval.observation.kind, "review");
  const dismissal = { ...approval, observation: { ...approval.observation, state: "dismissed" } };
  assert.deepEqual(problems([...complete, withdrawn, dismissal as Evidence]), [
    "review:failed:approvals_insufficient,changes_requested",
  ]);
  const overruled = [...complete, withdrawn, approval];
  assert.deepEqual(problems(overruled), ["review:failed:approvals_insufficient,changes_requested"]);
  assert.deepEqual(problems(overruled, { policy: IMPLEMENTED_POLICY }), [
    "review:failed:changes_requested",
  ]);
});

test("protection and code owners read only after the merge do not show what applied", () => {
  assert.deepEqual(problems(shift("protection", LATE)), [
    "protection:missing:protection_after_merge",
  ]);
  assert.deepEqual(problems(shift("codeowners", LATE)), [
    "codeowners:missing:codeowners_after_merge",
  ]);
  const weakened = snapshot("p", LATE, { ...find("protection"), requiredApprovals: 0 });
  assert.deepEqual(problems([...complete, weakened]), []);
});

test("a tag, release or publish out of order fails", () => {
  assert.deepEqual(problems(shift("tag", at("08:00"))), ["tag:failed:tag_before_merge"]);
  assert.deepEqual(problems(shift("release", at("08:00"))), [
    "release:failed:released_before_merge",
  ]);
  assert.deepEqual(problems(shift("publish", at("12:00"))), [
    "publish:failed:published_before_release",
  ]);
});

test("the last label and the last retrieval decide", () => {
  const rejected = snapshot("x", LATE, {
    kind: "application",
    artist: "artist-a",
    label: "rejected",
  });
  assert.deepEqual(problems([...complete, rejected]), [
    "onboarding:missing:application_not_approved",
  ]);
  assert.deepEqual(problems([...complete, { ...rejected, at: at("00:30") }]), []);
  const cid = find("release").bundleCid ?? "";
  const attempt = (retrieval: "failed" | "acknowledged", time: string): Evidence =>
    snapshot("y", time, { kind: "pin", cid, retrieval });
  assert.deepEqual(problems([...complete, attempt("failed", LATE)]), [
    "pin:failed:retrieval_failed",
  ]);
  assert.deepEqual(problems([...complete, attempt("failed", at("13:30"))]), []);
  assert.deepEqual(problems([...complete, attempt("acknowledged", LATE)]), []);
});

test("approval of the artist and every required check have to precede the merge", () => {
  const late = complete.map((e) =>
    e.observation.kind === "application" ? { ...e, at: "2030-01-01T00:00:00.000Z" } : e,
  );
  assert.deepEqual(problems(late), ["onboarding:failed:application_after_merge"]);
  const lint = (conclusion: "success" | "failure" | "skipped" | null, time = "06:00") =>
    snapshot(`lint-${time}`, at(time), {
      ...find("check"),
      name: "lint",
      workflow: "l",
      conclusion,
    });
  const required = change("protection", { requiredChecks: ["validate-bundle", "lint"] });
  const failed = ["protection:failed:required_check_not_successful"];
  assert.deepEqual(problems([...required, lint("success")]), []);
  assert.deepEqual(problems([...required, lint("failure")]), failed);
  assert.deepEqual(problems([...required, lint("skipped")]), failed);
  assert.deepEqual(problems([...required, lint(null)]), failed);
  assert.deepEqual(problems([...required, lint("success", "23:59")]), failed);
  assert.deepEqual(problems([...required, lint("success"), lint("failure", "23:59")]), failed);
  assert.deepEqual(problems([...complete, lint("failure")]), []);
  const elsewhere = (name: string, conclusion: "success" | "failure") =>
    snapshot("other", at("06:30"), { ...find("check"), name, workflow: "other", conclusion });
  assert.deepEqual(problems([...required, lint("failure"), elsewhere("lint", "success")]), failed);
  assert.deepEqual(problems([...required, lint("success"), elsewhere("lint", "success")]), []);
  assert.deepEqual(problems([...complete, elsewhere("validate-bundle", "failure")]), failed);
  assert.deepEqual(problems([...complete, elsewhere("validate-bundle", "success")]), []);
  const stale = { ...find("check"), name: "lint", workflow: "l", head: "f".repeat(40) };
  assert.deepEqual(problems([...required, snapshot("s", at("06:30"), stale)]), failed);
  const both = change("protection", { requiredChecks: ["validate-bundle", "validate"] });
  const unmerged = { ...find("check"), name: "validate", head: "f".repeat(40) };
  assert.deepEqual(problems([...both, snapshot("s", at("06:30"), unmerged)]), failed);
});

test("nothing admitted is not called observed, and an outsider's approval counts for nobody", () => {
  assert.equal(traceRelease(query, []).evidenceClass, "none");
  const outsider = change("review", { reviewer: "passer-by" });
  assert.equal(
    traceRelease({ ...query, policy: IMPLEMENTED_POLICY }, outsider).steps.review.state,
    "missing",
  );
});

test("two channels sharing an ID and time give one answer in any order", () => {
  const hook = (over: object): Evidence => ({
    ...snapshot("s-06", at("06:00"), { ...find("check"), ...over }),
    channel: "webhook",
    signature: "valid",
  });
  const poll = snapshot("s-06", at("06:00"), { ...find("check"), name: "other" });
  const set = [...complete, hook({ name: "extra" }), poll];
  assert.equal(traceRelease(query, set).digest, traceRelease(query, set.toReversed()).digest);
  const kinds = admit(query.repository, set)
    .accepted.map((e) => e.channel)
    .join();
  assert.equal(
    admit(query.repository, set.toReversed())
      .accepted.map((e) => e.channel)
      .join(),
    kinds,
  );
});

test("a review of another pull request does not count", () => {
  assert.deepEqual(problems(change("review", { number: 8 })), [
    "review:missing:approvals_insufficient",
  ]);
});

test("a required check that no job reports is found, as in the pinned template", () => {
  // The API requires `validate-bundle`. The template's job is called `validate`.
  assert.deepEqual(problems(change("check", { name: "validate" })), [
    "protection:failed:required_check_never_reported",
  ]);
});

test("one approval satisfies the implemented policy and not the documented one", () => {
  const one = complete.filter(
    (e) => !(e.observation.kind === "review" && e.observation.reviewer === "curator-2"),
  );
  const trace = traceRelease({ ...query, policy: IMPLEMENTED_POLICY }, one);
  assert.equal(trace.verdict, "verified");
  assert.equal(trace.reviewByPolicy[IMPLEMENTED_POLICY.name]?.state, "satisfied");
  assert.equal(trace.reviewByPolicy[DOCUMENTED_POLICY.name]?.state, "missing");
  assert.equal(traceRelease(query, one).verdict, "incomplete");
  assert.deepEqual(problems(complete, { curators: ["curator-1", "curator-2"] }), [
    "review:missing:panel_size_differs",
  ]);
});

test("stale, self, outside, dismissed and negative reviews do not count", () => {
  assert.deepEqual(problems(change("review", { commit: OTHER })), [
    "review:failed:approvals_insufficient,stale_review",
  ]);
  assert.deepEqual(problems(change("review", { state: "dismissed" })), [
    "review:missing:approvals_insufficient",
  ]);
  assert.deepEqual(problems(change("review", { reviewer: "passer-by" })), [
    "review:missing:approvals_insufficient",
  ]);
  const curators = ["artist-a", ...query.curators.slice(1)];
  assert.deepEqual(problems(change("review", { reviewer: "Artist-A" }), { curators }), [
    "review:failed:approvals_insufficient,self_review",
  ]);
  const objection = snapshot("r", LATE, {
    ...find("review"),
    reviewer: "curator-3",
    state: "changes_requested",
  });
  assert.deepEqual(problems([...complete, objection]), ["review:failed:changes_requested"]);
});

test("deliveries from elsewhere, badly signed or unchecked are refused, not failed", () => {
  const refusal = (over: Partial<Evidence>): string => {
    const evidence = complete.map((e) =>
      e.observation.kind === "release" ? { ...e, ...over } : e,
    );
    const trace = traceRelease(query, evidence);
    assert.equal(trace.steps.release.state, "missing");
    return trace.refused.map((r) => r.code).join();
  };
  const fullName = "SomeoneElse/art-waves";
  assert.equal(refusal({ repository: { id: 1, fullName } }), "wrong_repository");
  // A repository recreated under the same name keeps the name but not the ID.
  assert.equal(refusal({ repository: { ...query.repository, id: 1 } }), "wrong_repository");
  assert.equal(refusal({ signature: "invalid" }), "signature_invalid");
  assert.equal(refusal({ signature: "not_checked" }), "signature_not_checked");
});

test("one delivery ID with two payloads is a conflict and neither copy is used", () => {
  const original = complete.find((e) => e.observation.kind === "release");
  assert.ok(original);
  const altered: Evidence = {
    ...original,
    observation: { ...find("release"), bundleCid: find("release").metadataCid },
  };
  for (const evidence of [
    [...complete, altered],
    [altered, ...complete],
  ]) {
    const trace = traceRelease(query, evidence);
    assert.deepEqual(trace.refused, [{ id: original.id, code: "delivery_conflict" }]);
    assert.equal(trace.steps.release.state, "missing");
  }
});

test("release notes need a real bundle CID that metadata does not reuse", () => {
  assert.deepEqual(problems(change("release", { bundleCid: null })), [
    "release:missing:bundle_cid_absent",
    "pin:missing:bundle_cid_absent",
  ]);
  assert.ok(
    problems(change("release", { bundleCid: "bafyplaceholder" })).includes(
      "release:failed:bundle_cid_invalid",
    ),
  );
  const { bundleCid } = find("release");
  assert.deepEqual(problems(change("release", { metadataCid: bundleCid })), [
    "release:failed:metadata_reuses_bundle",
  ]);
  assert.ok(
    problems(change("release", { metadataCid: "not-a-cid" }))[0]?.startsWith(
      "release:failed:metadata_cid_invalid",
    ),
  );
  const swapped = snapshot("m", at("13:30"), { ...find("release"), metadataCid: OTHER_CID });
  assert.ok(problems([...complete, swapped])[0]?.startsWith("release:failed:metadata_cid_changed"));
  assert.deepEqual(problems(change("release", { metadataCid: null })), []);
  const dropped = snapshot("m", at("13:30"), { ...find("release"), metadataCid: null });
  assert.deepEqual(problems([...complete, dropped]), ["release:failed:metadata_cid_withdrawn"]);
  // The other way round is the documented order: the mint first, then its metadata.
  assert.deepEqual(problems([...complete, { ...dropped, at: at("12:00") }]), []);
  const edited = snapshot("e", at("13:30"), { ...find("release"), bundleCid: OTHER_CID });
  assert.ok(problems([...complete, edited])[0]?.startsWith("release:failed:release_cid_changed"));
  assert.deepEqual(problems(change("publish", { bundleCid: OTHER_CID })), [
    "publish:failed:published_other_cid",
  ]);
});

test("a pin acknowledgement is not a retrieval", () => {
  assert.deepEqual(problems(change("pin", { retrieval: "acknowledged" })), [
    "pin:missing:only_acknowledged",
  ]);
  assert.deepEqual(problems(change("pin", { retrieval: "failed" })), [
    "pin:failed:retrieval_failed",
  ]);
  const { bundleCid } = find("release");
  const bundleOnly = complete.filter(
    (e) => e.observation.kind !== "pin" || e.observation.cid === bundleCid,
  );
  assert.deepEqual(problems(bundleOnly), ["pin:missing:pin_absent"]);
});

test("publishing twice is one event unless the content changed or the order is wrong", () => {
  const publish = find("publish");
  assert.deepEqual(problems([...complete, snapshot("p", LATE, publish)]), []);
  const { metadataCid } = find("release");
  const other = snapshot("p", LATE, { ...publish, bundleCid: metadataCid ?? "" });
  assert.deepEqual(problems([...complete, other]), ["publish:failed:published_cid_changed"]);
  assert.deepEqual(problems(change("publish", { accepted: false })), [
    "publish:failed:publish_rejected",
  ]);
  const newer = snapshot("n", "2026-01-01T00:00:00.000Z", { ...publish, tag: "v1.10.0" });
  assert.deepEqual(problems([...complete, newer]), ["publish:failed:published_out_of_order"]);
  assert.deepEqual(problems([...complete, { ...newer, at: LATE }]), []);
  const older = { ...newer, observation: { ...publish, tag: "v0.9.0" } };
  assert.deepEqual(problems([...complete, older]), []);
});

test("evidence that is not exactly the known shape is rejected without echoing it", () => {
  const [first] = complete;
  assert.ok(first);
  const bad: unknown[] = [
    { ...first, note: "private-text" },
    { ...first, at: "yesterday" },
    { ...first, signature: "valid" },
    { ...first, repository: { id: "private-text", fullName: "x" } },
    { ...first, observation: { kind: "private-text" } },
    { ...first, observation: { kind: "constructor" } },
    { ...first, observation: { ...first.observation, extra: 1 } },
    { ...first, observation: { kind: "tag", tag: "v1.0.0", commit: "main" } },
  ];
  for (const item of bad) {
    assert.throws(
      () => parseEvidence([item]),
      (e) => e instanceof EvidenceError && !e.message.includes("private-text"),
    );
  }
  assert.throws(() => parseEvidence([null]), EvidenceError);
  assert.throws(() => parseEvidence({}), EvidenceError);
});
