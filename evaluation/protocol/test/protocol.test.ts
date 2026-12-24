import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { ContractError, sha256, sliceLines } from "@generatedart/contracts";
import { claim, source, SYNTHETIC_TEXT } from "../../../packages/contracts/test/builders.ts";
import {
  type Answer,
  type AnswerEntry,
  Cohort,
  type CohortManifest,
  commitAnswer,
  evaluateGate,
  evaluateProvenance,
  type Expected,
  findLeaks,
  findOverlap,
  type GateInput,
  type GateLevel,
  gitReader,
  newAnswerEntry,
  openAnswerKey,
  parseAnswer,
  parseAnswerKey,
  policyProblems,
  POLICIES,
  policyDigest,
  Result,
  type ResultDraft,
  scoreAnswer,
  signTest,
  syntheticCohort,
  syntheticResults,
  wilson95,
} from "../src/index.ts";

const configDigest = sha256("config");
const cleanFor = (cohort: CohortManifest) => ({
  cohortDigest: cohort.digest,
  configDigest,
  sources: ["prompt"],
  leaks: [],
  valuesNotSearchable: [],
});
const gate = (cohort: CohortManifest, results: GateInput["results"], more = {}) =>
  evaluateGate({
    cohort,
    policy: POLICIES[cohort.level],
    results,
    seen: [],
    leakReport: cleanFor(cohort),
    ...more,
  });
const failFirst = (d: ResultDraft, outcome: "fail" | "skip") =>
  d.checks.map((c, i) => (i === 0 ? { ...c, outcome } : c));
const rejects = (fn: () => unknown, code: string) => {
  assert.throws(fn, (e) => e instanceof ContractError && e.code === code);
};

describe("thresholds", () => {
  for (const [level, need] of [
    ["L1", 45],
    ["L2", 40],
    ["L3", 70],
    ["L4", 180],
  ] as [GateLevel, number][]) {
    it(`${level} needs exactly ${need}`, () => {
      const cohort = syntheticCohort(level);
      const below = gate(cohort, syntheticResults(cohort, need - 1));
      assert.equal(below.disposition, "not_met");
      assert.deepEqual(below.reasons, ["too_few_accepted"]);
      const at = gate(cohort, syntheticResults(cohort, need));
      assert.equal(at.disposition, "met");
      assert.equal(at.accepted, need);
    });
  }

  it("never qualifies synthetic or example evidence, and never promotes", () => {
    const run = (change: Parameters<typeof syntheticCohort>[1]) => {
      const cohort = syntheticCohort("L2", change);
      return gate(cohort, syntheticResults(cohort, 50));
    };
    assert.equal(run(undefined).qualifies, false);
    const example = run((c) => {
      c.evidenceClass = "observed";
      c.purpose = "example";
    });
    assert.equal(example.disposition, "met");
    assert.equal(example.promotion, "not_available");
    const real = run((c) => {
      c.evidenceClass = "observed";
    });
    assert.equal(real.qualifies, true);
    assert.equal(real.promotion, "requires_owner_decision");
  });

  it("L3 needs 90 correct oracles as well as 70 accepted tasks", () => {
    const cohort = syntheticCohort("L3");
    const withOracleFailures = (n: number) =>
      gate(
        cohort,
        syntheticResults(cohort, 85, (r, i) => {
          if (i >= 100 - n && r.oracle) r.oracle.outcome = "fail";
        }),
      );
    assert.equal(withOracleFailures(10).disposition, "met");
    const eleven = withOracleFailures(11);
    assert.equal(eleven.disposition, "not_met");
    assert.deepEqual(eleven.reasons, ["oracle_accuracy_too_low"]);
    assert.equal(eleven.oracle?.correct, 89);
  });
});

describe("evidence that cannot pass", () => {
  const cohort = syntheticCohort("L2");
  const one = (change: Parameters<typeof syntheticResults>[2]) =>
    gate(
      cohort,
      syntheticResults(cohort, 50, (r, i) => {
        if (i === 0) change?.(r, i);
      }),
    );

  it("names the exact reason for each single defect", () => {
    const cohort = syntheticCohort("L3");
    const one = (change: (d: ResultDraft) => void) => {
      const results = syntheticResults(cohort, 100, (d, i) => {
        if (i === 0) change(d);
      });
      const [item] = gate(cohort, results).items;
      return [item?.state, ...(item?.reasons ?? [])];
    };
    const unfinished = { outputDigest: null, checks: [], oracle: null, review: null };
    for (const [expected, change] of [
      [["accepted"], () => undefined],
      [
        ["pending", "not_run"],
        (d) => Object.assign(d, unfinished, { status: "not_run", reasonCode: "no_runner" }),
      ],
      [
        ["rejected", "status_timeout"],
        (d) => Object.assign(d, unfinished, { status: "timeout", reasonCode: "too_slow" }),
      ],
      [["rejected", "check_failed"], (d) => (d.checks = failFirst(d, "fail"))],
      [["pending", "check_missing"], (d) => (d.checks = failFirst(d, "skip"))],
      [["pending", "oracle_not_run"], (d) => (d.oracle = null)],
      [["pending", "oracle_not_run"], (d) => d.oracle && (d.oracle.outcome = "skip")],
      [["rejected", "oracle_failed"], (d) => d.oracle && (d.oracle.outcome = "fail")],
      [["invalid", "oracle_replaced"], (d) => d.oracle && (d.oracle.digest = sha256("easier"))],
      [["pending", "review_missing"], (d) => (d.review = null)],
      [
        ["pending", "review_is_for_another_output"],
        (d) => d.review && (d.review.outputDigest = sha256("older")),
      ],
      [["rejected", "reviewer_rejected"], (d) => d.review && (d.review.verdict = "reject")],
      [["invalid", "self_review"], (d) => d.review && (d.review.reviewer = "candidate-1")],
      [["pending", "critical_regression_unchecked"], (d) => (d.criticalRegression = null)],
      [["pending", "receipt_missing"], (d) => (d.receiptDigest = null)],
      [["rejected", "too_many_attempts"], (d) => (d.attempts = 2)],
      [["pending", "time_not_measured"], (d) => (d.activeMs = null)],
      [["rejected", "over_time_budget"], (d) => (d.activeMs = 10 ** 9)],
      [["invalid", "started_before_freeze"], (d) => (d.startedAt = "2026-01-20T00:00:00.000Z")],
      [["invalid", "evidence_class_mismatch"], (d) => (d.evidenceClass = "observed")],
    ] as [string[], (d: ResultDraft) => unknown][]) {
      assert.deepEqual(one(change), expected);
    }
    const authored = syntheticCohort("L3", (d) => {
      d.authors.push("candidate-1");
    });
    const [item] = gate(authored, syntheticResults(authored, 100)).items;
    assert.deepEqual(item?.reasons, ["candidate_wrote_the_cohort"]);
  });

  it("tells a result of another cohort from one for an unknown item", () => {
    const cohort = syntheticCohort("L1");
    const results = syntheticResults(cohort, 50);
    const moved = syntheticResults(cohort, 50, (d, i) => {
      if (i === 0) d.cohortDigest = sha256("another cohort");
    });
    assert.deepEqual(gate(cohort, moved).reasons, ["result_for_another_cohort"]);
    const extra = syntheticResults(cohort, 50, (d) => {
      d.itemId = "unknown-item";
      d.receiptDigest = null;
      d.review = null;
    }).slice(0, 1);
    assert.deepEqual(gate(cohort, [...results, ...extra]).reasons, ["result_for_unknown_item"]);
  });

  it("treats a missing result, check, review, receipt or measurement as incomplete", () => {
    const missing = gate(cohort, syntheticResults(cohort, 50).slice(1));
    assert.equal(missing.disposition, "incomplete");
    assert.equal(missing.total, 50);
    for (const [change, reason] of [
      [(r) => (r.checks = r.checks.slice(1)), "check_missing"],
      [(r) => (r.checks[0]!.outcome = "skip"), "check_missing"],
      [(r) => (r.review = null), "review_missing"],
      [(r) => (r.receiptDigest = null), "receipt_missing"],
      [(r) => (r.activeMs = null), "time_not_measured"],
      [(r) => (r.criticalRegression = null), "critical_regression_unchecked"],
    ] as [NonNullable<Parameters<typeof syntheticResults>[2]>, string][]) {
      const report = one(change);
      assert.equal(report.disposition, "incomplete", reason);
      assert.deepEqual(report.items[0]?.reasons, [reason]);
    }
  });

  it("does not accept a review of another patch", () => {
    const report = one((r) => (r.outputDigest = sha256("changed after review")));
    assert.equal(report.disposition, "incomplete");
    assert.deepEqual(report.items[0]?.reasons, ["review_is_for_another_output"]);
  });

  it("keeps an unrun oracle explicit", () => {
    const l3 = syntheticCohort("L3");
    for (const change of ["null", "skip"]) {
      const report = gate(
        l3,
        syntheticResults(l3, 100, (r, i) => {
          if (i !== 0) return;
          r.oracle = change === "null" || !r.oracle ? null : { ...r.oracle, outcome: "skip" };
        }),
      );
      assert.ok(report.reasons.includes("oracle_unrun"));
      assert.equal(report.disposition, "incomplete");
      assert.equal(report.oracle?.unrun, 1);
    }
  });

  it("invalidates replaced oracles, wrong revisions, self review and early starts", () => {
    const l3 = syntheticCohort("L3");
    const replaced = gate(
      l3,
      syntheticResults(l3, 100, (r) => {
        if (r.oracle) r.oracle.digest = sha256("easier oracle");
      }),
    );
    assert.equal(replaced.disposition, "invalid");
    for (const [change, reason] of [
      [(r) => (r.subject = { ...r.subject, revision: "b".repeat(40) }), "wrong_revision"],
      [(r) => (r.review!.reviewer = r.candidate.id), "self_review"],
      [(r) => (r.startedAt = "2026-01-31T00:00:00.000Z"), "started_before_freeze"],
      [(r) => (r.evidenceClass = "observed"), "evidence_class_mismatch"],
    ] as [NonNullable<Parameters<typeof syntheticResults>[2]>, string][]) {
      const report = one(change);
      assert.equal(report.disposition, "invalid", reason);
      assert.ok(report.items[0]?.reasons.includes(reason));
    }
  });

  it("fails on one violation or critical regression, however good the rest is", () => {
    for (const change of [
      (r) => r.violations.push("permission_violation"),
      (r) => (r.criticalRegression = true),
    ] as NonNullable<Parameters<typeof syntheticResults>[2]>[]) {
      const report = one(change);
      assert.equal(report.disposition, "failed");
      assert.equal(report.qualifies, false);
    }
  });

  it("keeps exclusions, timeouts and over-budget work in the denominator", () => {
    const report = gate(
      cohort,
      syntheticResults(cohort, 50, (r, i) => {
        if (i < 10) {
          r.status = i < 5 ? "excluded" : "timeout";
          r.reasonCode = "fixture";
          r.review = null;
        } else if (i === 10) r.activeMs = POLICIES.L2.maxActiveMs + 1;
      }),
    );
    assert.equal(report.total, 50);
    assert.equal(report.accepted, 39);
    assert.equal(report.disposition, "not_met");
  });

  it("refuses duplicate, foreign and mixed-candidate results", () => {
    const results = syntheticResults(cohort, 50);
    assert.ok(gate(cohort, [...results, results[0]!]).reasons.includes("duplicate_result"));
    const other = syntheticCohort("L2", undefined, "b");
    assert.equal(gate(cohort, syntheticResults(other, 50)).disposition, "invalid");
    const mixed = one((r) => (r.candidate = { ...r.candidate, configDigest: sha256("tuned") }));
    assert.ok(mixed.reasons.includes("candidate_changed_during_run"));
  });

  it("refuses a policy changed after the freeze or a smaller cohort", () => {
    const results = syntheticResults(cohort, 30);
    const eased = gate(cohort, results, { policy: { ...POLICIES.L2, minAccepted: 30 } });
    assert.equal(eased.disposition, "invalid");
    assert.ok(eased.reasons.includes("policy_changed_after_freeze"));
    const other = gate(cohort, results, { policy: POLICIES.L1 });
    assert.ok(other.reasons.includes("policy_level_mismatch"));
    const small = syntheticCohort("L2", (c) => c.items.splice(40));
    assert.ok(gate(small, syntheticResults(small, 40)).reasons.includes("cohort_size_mismatch"));
  });

  it("does not let the person who wrote the answers be the candidate", () => {
    const report = one((r) => (r.candidate = { ...r.candidate, id: "cohort-author" }));
    assert.equal(report.disposition, "invalid");
  });
});

describe("cohort independence", () => {
  it("rejects duplicate fixtures and two variants of one repair", () => {
    for (const change of [
      (c) => (c.items[1]!.inputDigest = c.items[0]!.inputDigest),
      (c) => (c.items[1]!.lineage = c.items[0]!.lineage),
    ] as NonNullable<Parameters<typeof syntheticCohort>[1]>[]) {
      rejects(() => syntheticCohort("L2", change), "semantic_violation");
    }
  });

  it("detects each kind of overlap with seen data", () => {
    const seen = syntheticCohort(
      "L2",
      (c) => {
        c.items.forEach((i) => (i.originatedAt = "2026-01-01T00:00:00.000Z"));
      },
      "s",
    );
    const heldOut = (change?: (c: CohortManifest["items"][number]) => void) =>
      syntheticCohort("L2", (c) => change?.(c.items[0]!));
    assert.deepEqual(findOverlap(heldOut(), [seen]), []);
    for (const [change, reason] of [
      [(i) => (i.inputDigest = seen.items[3]!.inputDigest), "input"],
      [(i) => (i.lineage = seen.items[3]!.lineage), "lineage"],
      [(i) => (i.family = seen.items[3]!.family), "family"],
      [(i) => (i.originatedAt = "2025-12-01T00:00:00.000Z"), "time"],
    ] as [(i: CohortManifest["items"][number]) => void, string][]) {
      const cohort = heldOut(change);
      assert.equal(findOverlap(cohort, [seen])[0]?.reason, reason);
      const report = gate(cohort, syntheticResults(cohort, 50), { seen: [seen] });
      assert.equal(report.disposition, "invalid");
    }
  });

  it("is closed and digested", () => {
    const cohort = syntheticCohort("L1");
    rejects(() => Cohort.parse({ ...cohort, note: "x" }), "schema_violation");
    rejects(() => Cohort.parse({ ...cohort, id: "other" }), "digest_mismatch");
    const [result] = syntheticResults(cohort, 1);
    rejects(() => Result.parse({ ...result, activeMs: 1 }), "digest_mismatch");
    rejects(() => Result.parse({ ...result, activeMs: undefined }), "schema_violation");
  });
});

const REV = "c".repeat(40);
const FILE = Buffer.from("line one\nconst seed = 42;\nline three\n");
const cite = (startLine: number, endLine: number, revision = REV) => ({
  path: "src/a.ts",
  revision,
  startLine,
  endLine,
  digest: sha256(endLine <= 3 ? sliceLines(FILE, startLine, endLine) : "x"),
});
const readAt = (path: string, revision: string) =>
  path === "src/a.ts" && revision === REV ? FILE : undefined;

describe("answers", () => {
  const expected: Expected = {
    abstain: false,
    facts: [{ id: "seed", value: 42, tolerance: 0 }],
    citations: [cite(2, 2)],
  };
  const answer = (change: Partial<Answer> = {}): Answer =>
    parseAnswer({
      itemId: "q-1",
      abstained: false,
      facts: [{ id: "seed", value: 42 }],
      citations: [cite(1, 2)],
      ...change,
    });
  const outcome = (change: Partial<Answer>, want = expected) =>
    scoreAnswer(answer(change), want, readAt).outcome;

  it("needs the right fact and evidence that resolves to its exact bytes", () => {
    assert.equal(outcome({}), "correct");
    assert.equal(outcome({ facts: [{ id: "seed", value: 43 }] }), "incorrect");
    assert.equal(outcome({ facts: [{ id: "seed", value: "42" }] }), "incorrect");
    assert.equal(outcome({ facts: [] }), "incorrect");
    assert.equal(outcome({ citations: [] }), "unsupported");
    assert.equal(outcome({ citations: [cite(1, 1)] }), "unsupported");
    assert.equal(outcome({ citations: [cite(1, 2, "d".repeat(40))] }), "unsupported");
    assert.equal(outcome({ citations: [cite(1, 90)] }), "unsupported");
    // The same bytes, cited at another commit beside the right one.
    const elsewhere = scoreAnswer(
      answer({ citations: [cite(2, 2), cite(2, 2, "d".repeat(40))] }),
      expected,
      (path) => readAt(path, REV),
    );
    assert.deepEqual(elsewhere.reasons, ["citation_at_another_revision"]);
    const forged = { ...cite(1, 2), digest: sha256("forged") };
    assert.equal(outcome({ citations: [forged] }), "unsupported");
    // One good citation does not excuse a fabricated one.
    assert.equal(outcome({ citations: [cite(1, 2), forged] }), "unsupported");
  });

  it("does not reward guessing extra values", () => {
    const facts = [
      { id: "seed", value: 42 },
      { id: "seed2", value: 43 },
    ];
    assert.equal(outcome({ facts }), "incorrect");
  });

  it("scores abstention separately from being wrong", () => {
    const abstained = { abstained: true, facts: [], citations: [] };
    assert.equal(outcome(abstained), "abstained");
    const unanswerable = { abstain: true, facts: [], citations: [] };
    assert.equal(outcome(abstained, unanswerable), "correct");
    assert.equal(outcome({}, unanswerable), "incorrect");
  });

  it("reads committed bytes from a clone and not the working tree", (t) => {
    const dir = temp(t);
    const git = (...args: string[]) =>
      execFileSync("git", [
        "-C",
        dir,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.invalid",
        ...args,
      ])
        .toString()
        .trim();
    git("init", "-q");
    writeFileSync(join(dir, "a.txt"), "committed\n");
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "-qm", "x");
    const head = git("rev-parse", "HEAD");
    writeFileSync(join(dir, "a.txt"), "edited\n");
    const read = gitReader(dir);
    assert.equal(Buffer.from(read("a.txt", head) ?? []).toString(), "committed\n");
    assert.equal(read("missing.txt", head), undefined);
    assert.equal(read("../a.txt", head), undefined);
    assert.equal(read("a.txt", "HEAD"), undefined);
    git("-c", "commit.gpgsign=false", "commit", "-qam", "y");
    git("replace", head, git("rev-parse", "HEAD"));
    assert.equal(Buffer.from(read("a.txt", head) ?? []).toString(), "committed\n");
  });
});

function temp(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "gart-eval-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function keyed(): { cohort: CohortManifest; entries: AnswerEntry[]; key: object } {
  const entries: AnswerEntry[] = [];
  const cohort = syntheticCohort("L1", (c) => {
    for (const item of c.items) {
      const entry = newAnswerEntry(item.id, {
        abstain: false,
        facts: [
          item.id === "a-001"
            ? { id: "n", value: 7, tolerance: 0 }
            : { id: "n", value: `a distinctive answer for ${item.id}`, tolerance: null },
        ],
        citations: [cite(2, 2)],
      });
      entries.push(entry);
      item.answerCommitment = commitAnswer(entry);
    }
  });
  return {
    cohort,
    entries,
    key: { schema: "AnswerKey", version: 1, cohortId: cohort.id, entries },
  };
}

describe("private answer keys", () => {
  it("matches the public commitments or is refused", () => {
    const { cohort, key, entries } = keyed();
    assert.equal(parseAnswerKey(key, cohort).entries.length, 50);
    entries[0]!.expected.facts[0]!.value = 8;
    rejects(() => parseAnswerKey(key, cohort), "digest_mismatch");
  });

  it("salts commitments, so a guess cannot be confirmed", () => {
    const value: Expected = { abstain: true, facts: [], citations: [] };
    assert.notEqual(
      commitAnswer(newAnswerEntry("q", value)),
      commitAnswer(newAnswerEntry("q", value)),
    );
  });

  it("opens only for a verifier, outside Git and CI, with private permissions", (t) => {
    const { cohort, key } = keyed();
    const dir = temp(t);
    const path = join(dir, "key.json");
    writeFileSync(path, JSON.stringify(key), { mode: 0o600 });
    const open = (role = "verifier", id = "verifier-1", env = {}, at = path) =>
      openAnswerKey(at, cohort, { id, role }, { candidates: ["writer-1"], env });
    assert.equal(open().entries.length, 50);
    for (const role of ["writer", "reader", "runner", "owner"]) {
      rejects(() => open(role), "classification_violation");
    }
    rejects(() => open("verifier", "writer-1"), "classification_violation");
    rejects(() => open("verifier", "v", { CI: "true" }), "classification_violation");
    chmodSync(path, 0o644);
    rejects(() => open(), "classification_violation");
    chmodSync(path, 0o600);
    mkdirSync(join(dir, ".git"));
    rejects(() => open(), "classification_violation");
  });

  it("finds leaked canaries, salts and values, and admits what it cannot search for", () => {
    const { cohort, key, entries } = keyed();
    const parsed = parseAnswerKey(key, cohort);
    const about = { cohortDigest: cohort.digest, configDigest };
    const quiet = findLeaks(parsed, about, [{ source: "prompt", text: "What is the seed? 7" }]);
    assert.deepEqual(quiet, { ...cleanFor(cohort), valuesNotSearchable: ["a-001"] });
    const leaked = findLeaks(parsed, about, [
      { source: "memory", text: `note ${entries[0]!.canary}` },
      { source: "prompt", text: "A  Distinctive\nanswer for a-002" },
    ]);
    assert.deepEqual(
      leaked.leaks.map((l) => [l.itemId, l.source, l.kind]),
      [
        ["a-001", "memory", "canary"],
        ["a-002", "prompt", "value"],
      ],
    );
    const report = gate(cohort, syntheticResults(cohort, 50), { leakReport: leaked });
    assert.equal(report.disposition, "invalid");
    assert.ok(report.reasons.includes("answer_leaked"));
    const unchecked = gate(cohort, syntheticResults(cohort, 50), { leakReport: null });
    assert.equal(unchecked.disposition, "incomplete");
  });
});

describe("input that did not come from this code", () => {
  const cohort = syntheticCohort("L3");
  const results = syntheticResults(cohort, 100);

  it("applies only the published policy, even when the cohort pins an easier one", () => {
    const easy = { ...POLICIES.L3, items: 1, minAccepted: 0, minOracleCorrect: 0 };
    const tiny = syntheticCohort("L3", (c) => {
      c.items.splice(1);
      c.policyDigest = policyDigest(easy);
    });
    const report = gate(tiny, syntheticResults(tiny, 0), { policy: easy });
    assert.equal(report.disposition, "invalid");
    assert.deepEqual(report.reasons, ["policy_is_not_the_published_one"]);
  });

  it("parses cohorts, results and leak reports again", () => {
    for (const change of [
      { criticalRegression: undefined },
      { receiptDigest: undefined },
      { activeMs: NaN },
      { attempts: NaN },
    ]) {
      const changed = results.map((r) => ({ ...r, ...change })) as unknown as typeof results;
      rejects(() => gate(cohort, changed), "schema_violation");
    }
    const edited = [{ ...results[0]!, activeMs: 1 }, ...results.slice(1)];
    rejects(() => gate(cohort, edited), "digest_mismatch");
    rejects(() => gate({ ...cohort, id: "another" }, results), "digest_mismatch");
    rejects(() => gate(cohort, results, { leakReport: { leaks: [] } }), "schema_violation");
  });

  it("binds a leak check to the run and shows what it covered", () => {
    const leaks = (change: object) =>
      gate(cohort, results, { leakReport: { ...cleanFor(cohort), ...change } });
    assert.deepEqual(leaks({ cohortDigest: sha256("x") }).reasons, ["leak_check_for_another_run"]);
    assert.deepEqual(leaks({ configDigest: sha256("x") }).reasons, ["leak_check_for_another_run"]);
    const nothing = leaks({ sources: [] });
    assert.equal(nothing.disposition, "incomplete");
    assert.deepEqual(nothing.reasons, ["leak_check_searched_nothing"]);
    const unsearchable = leaks({ valuesNotSearchable: ["a-001", "a-002"] });
    assert.deepEqual(unsearchable.leakCheck, { sources: 1, valuesNotSearchable: 2 });
    assert.equal(unsearchable.seenCohorts, 0);
  });

  it("needs a receipt and a decision for each item, from someone who did not write the cohort", () => {
    const reasons = (change: (d: ResultDraft) => void) =>
      gate(cohort, syntheticResults(cohort, 100, change)).reasons;
    assert.deepEqual(
      reasons((d) => {
        d.receiptDigest = sha256("one");
      }),
      ["receipt_used_twice"],
    );
    assert.deepEqual(
      reasons((d) => {
        if (d.review) d.review.decisionDigest = sha256("one");
      }),
      ["decision_used_twice"],
    );
    const own = gate(
      cohort,
      syntheticResults(cohort, 100, (d) => {
        if (d.review) d.review.reviewer = "cohort-author";
      }),
    );
    assert.equal(own.disposition, "invalid");
    assert.deepEqual(own.items[0]?.reasons, ["reviewer_wrote_the_cohort"]);
  });
});

describe("L0 provenance", () => {
  const good = source();
  const bytes = () => Buffer.from(SYNTHETIC_TEXT);
  it("resolves claims to matching bytes and keeps gaps apart", () => {
    const gap = claim({ id: "clm_gap", kind: "gap", basis: "unknown", evidence: [] });
    const report = evaluateProvenance([good, claim(), gap], bytes);
    assert.equal(report.disposition, "met");
    assert.deepEqual([report.claims, report.gaps, report.resolved], [2, 1, 1]);
  });
  it("does not pass changed, missing or unreadable evidence, or gaps alone", () => {
    assert.equal(evaluateProvenance([claim()], bytes).disposition, "not_met");
    const changed = evaluateProvenance([good, claim()], () => Buffer.from("other"));
    assert.deepEqual(changed.failures, [{ claimId: "clm_example-seed", code: "content_mismatch" }]);
    const unread = evaluateProvenance([good, claim()], () => undefined);
    assert.equal(unread.disposition, "incomplete");
    assert.equal(evaluateProvenance([], bytes).disposition, "incomplete");
  });
});

describe("statistics and command line", () => {
  it("matches published Wilson intervals", () => {
    const { low, high } = wilson95(45, 50);
    assert.ok(Math.abs(low - 0.7864) < 5e-4 && Math.abs(high - 0.9565) < 5e-4);
    assert.equal(wilson95(0, 10).low, 0);
    assert.equal(wilson95(10, 10).high, 1);
    assert.throws(() => wilson95(1, 0), RangeError);
  });

  it("computes the sign test exactly, for large counts too", () => {
    assert.equal(signTest(600, 600), 1);
    assert.equal(signTest(0, 10), 2 / 1024);
    assert.ok(signTest(700, 800) > 0.009 && signTest(700, 800) < 0.011);
    for (const bad of [NaN, -1, 1.5]) assert.throws(() => signTest(bad, 3), RangeError);
  });

  it("exits non-zero unless the gate is met", (t) => {
    const dir = temp(t);
    const cohort = syntheticCohort("L1");
    const write = (name: string, body: string) => {
      writeFileSync(join(dir, name), body);
      return join(dir, name);
    };
    const run = (accepted: number) =>
      spawnSync(
        process.execPath,
        [
          new URL("../src/cli.ts", import.meta.url).pathname,
          "gate",
          write("cohort.json", JSON.stringify(cohort)),
          write(
            "results.jsonl",
            syntheticResults(cohort, accepted)
              .map((r) => `${JSON.stringify(r)}\n`)
              .join(""),
          ),
          "--leaks",
          write("leaks.json", JSON.stringify(cleanFor(cohort))),
        ],
        { encoding: "utf8" },
      );
    assert.equal(run(44).status, 1);
    const met = run(45);
    assert.equal(met.status, 0, met.stderr);
    assert.equal((JSON.parse(met.stdout) as { qualifies: boolean }).qualifies, false);
  });
});

describe("frozen cohorts", () => {
  it("the L1 website cohort is intact, pins today's policy and holds no answer", () => {
    const text = readFileSync(
      new URL("../cohorts/l1-website-363e142-a.json", import.meta.url),
      "utf8",
    );
    const cohort = Cohort.parse(JSON.parse(text));
    assert.deepEqual(policyProblems(cohort, POLICIES.L1), []);
    assert.equal(new Set(cohort.items.map((i) => i.subject.revision)).size, 1);
    // Nobody has run it, and the gate must say so.
    const report = gate(cohort, [], { leakReport: null });
    assert.equal(report.disposition, "incomplete");
    assert.equal(report.states.pending, 50);
    assert.doesNotMatch(text, /canary-|"salt"|"question"/);
  });
});
