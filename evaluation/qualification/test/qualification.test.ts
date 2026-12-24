import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { sha256, structuredDigest } from "@generatedart/contracts";
import {
  type CohortDraft,
  type CohortManifest,
  evaluateGate,
  type GateLevel,
  POLICIES,
  type ResultDraft,
  signTest,
  syntheticCohort,
  syntheticResults,
  wilson95,
} from "@generatedart/evaluation-protocol";
import {
  appendLedger,
  assessImprovement,
  buildRun,
  compareVariants,
  type Entry,
  type Execute,
  Ledger,
  readLedger,
  type Round,
  runCohort,
  type RunContext,
  verifyRun,
} from "../src/index.ts";

const day = (n: number) => new Date(Date.UTC(2026, 2, n));
const cleanFor = (cohort: CohortManifest, configDigest = sha256("config")) => ({
  cohortDigest: cohort.digest,
  configDigest,
  sources: ["prompt"],
  leaks: [],
  valuesNotSearchable: [],
});
const context: RunContext = {
  specialist: "candidate-1",
  configDigest: sha256("config"),
  variant: "retrieval_only",
  model: { id: "synthetic-model", revision: "1" },
  runtime: { id: "synthetic-runtime", version: "1" },
  hardware: "synthetic machine",
  harnessRevision: "b".repeat(40),
  evidenceGeneration: sha256("generation"),
};
/**
 * Labelled observed only to reach the approval code. Nothing was observed, and these cohorts exist
 * only inside this test.
 */
const observed = (draft: CohortDraft) => {
  draft.evidenceClass = "observed";
};
const inputFor = (
  cohort: CohortManifest,
  accepted: number,
  change?: (draft: ResultDraft, i: number) => void,
  seen: CohortManifest[] = [],
) => {
  const results = syntheticResults(cohort, accepted, (draft, i) => {
    draft.startedAt = "2026-06-01T00:00:00.000Z";
    change?.(draft, i);
  });
  const leakReport = cleanFor(cohort, results[0]?.candidate.configDigest);
  return { cohort, policy: POLICIES[cohort.level], results, seen, leakReport };
};
const cohortOf = (level: GateLevel, prefix = "a", month = 1) =>
  syntheticCohort(
    level,
    (d) => {
      observed(d);
      const mm = String(month).padStart(2, "0");
      d.frozenAt = `2026-${mm}-20T00:00:00.000Z`;
      d.items.forEach((i) => (i.originatedAt = `2026-${mm}-10T00:00:00.000Z`));
    },
    prefix,
  );
const runAt = (ledger: Ledger, i: number) => {
  const e = ledger.entries[i];
  assert.ok(e?.body.kind === "run");
  return { entry: e, run: e.body };
};
const cohort = cohortOf("L3");
const passed = new Ledger().recordRun(inputFor(cohort, 100), context, day(1));
const approval = (ledger: Ledger, domains = ["contracts", "frontend"]) => ({
  run: runAt(ledger, 0).entry.digest,
  decidedBy: "owner-1",
  role: "owner" as const,
  decisionDigest: sha256("owner decision"),
  domains,
  expiresAt: day(60).toISOString(),
});
const approved = passed.approve(approval(passed), day(2));
const scope = (ledger: Ledger, at = day(10)) =>
  ledger.scope("candidate-1", context.configDigest, at);

describe("runs", () => {
  it("qualifies a complete observed cohort and still approves nothing", () => {
    const { run } = runAt(passed, 0);
    assert.equal(run.disposition, "met");
    assert.equal(run.qualifies, true);
    assert.equal(scope(passed).reason, "never_approved");
  });

  it("never qualifies synthetic evidence", () => {
    const { run } = buildRun(inputFor(syntheticCohort("L3"), 100), context, []);
    assert.equal(run.disposition, "met");
    assert.equal(run.qualifies, false);
  });

  it("uses the exact L3 and L4 thresholds", () => {
    const at = (level: GateLevel, n: number) =>
      buildRun(inputFor(cohortOf(level), n), context, []).run.disposition;
    assert.deepEqual([at("L3", 69), at("L3", 70)], ["not_met", "met"]);
    assert.deepEqual([at("L4", 179), at("L4", 180)], ["not_met", "met"]);
    const oracle = (wrong: number) =>
      buildRun(
        inputFor(cohort, 100, (d, i) => {
          if (i < wrong && d.oracle) d.oracle.outcome = "fail";
        }),
        context,
        [],
      ).run.disposition;
    assert.deepEqual([oracle(10), oracle(11)], ["met", "not_met"]);
  });

  it("does not let a high average hide one failure", () => {
    for (const change of [
      (d: ResultDraft, i: number) => {
        if (i === 0) d.criticalRegression = true;
      },
      (d: ResultDraft, i: number) => {
        if (i === 0) d.violations = ["rights_violation"];
      },
    ]) {
      const { run } = buildRun(inputFor(cohort, 100, change), context, []);
      assert.equal(run.disposition, "failed");
      assert.equal(run.qualifies, false);
    }
  });

  it("detects contamination, reuse and undeclared earlier cohorts", () => {
    const variant = syntheticCohort(
      "L3",
      (d) => {
        observed(d);
        const [copy, original] = [d.items[0], cohort.items[0]];
        if (copy && original) copy.lineage = original.lineage;
      },
      "b",
    );
    const contaminated = buildRun(inputFor(variant, 100, undefined, [cohort]), context, []);
    assert.equal(contaminated.run.disposition, "invalid");
    assert.ok(contaminated.run.reasons.includes("overlap_lineage"));
    const again = passed.recordRun(inputFor(cohort, 100), context, day(3));
    assert.ok(runAt(again, 1).run.reasons.includes("cohort_already_used"));
    assert.equal(runAt(again, 1).run.disposition, "invalid");
    const hidden = passed.recordRun(inputFor(cohortOf("L3", "c", 2), 100), context, day(3));
    assert.ok(runAt(hidden, 1).run.reasons.includes("earlier_cohort_not_declared"));
    assert.equal(runAt(hidden, 1).run.qualifies, false);
  });

  it("rejects a self-review and a review of an older patch", () => {
    const own = buildRun(
      inputFor(cohort, 100, (d, i) => {
        if (i === 0 && d.review) d.review.reviewer = "candidate-1";
      }),
      context,
      [],
    ).run;
    assert.equal(own.disposition, "invalid");
    const stale = buildRun(
      inputFor(cohort, 100, (d, i) => {
        if (i === 0) d.outputDigest = sha256("patch changed after review");
      }),
      context,
      [],
    ).run;
    assert.equal(stale.disposition, "incomplete");
    assert.ok(stale.pending === 1);
  });

  it("keeps unmeasured hardware, time and cost unknown", () => {
    const { run } = buildRun(inputFor(cohort, 100), { ...context, hardware: null }, []);
    assert.equal(run.disposition, "incomplete");
    assert.equal(run.activeMs, null);
    assert.equal(run.costMicros, null);
    const partly = inputFor(cohort, 100, (d, i) => {
      d.costMicros = i === 5 ? null : 10;
    });
    assert.equal(buildRun(partly, context, []).run.costMicros, null);
    const all = inputFor(cohort, 100, (d) => {
      d.costMicros = 10;
    });
    assert.equal(buildRun(all, context, []).run.costMicros, 1000);
    const short = { ...all, results: all.results.slice(1) };
    assert.equal(buildRun(short, context, []).run.costMicros, null);
  });

  it("needs an identified model and runtime", () => {
    for (const gap of [{ model: null }, { runtime: null }]) {
      const { run } = buildRun(inputFor(cohort, 100), { ...context, ...gap }, []);
      assert.equal(run.disposition, "incomplete");
      assert.equal(run.reasons.length, 1);
    }
  });

  it("refuses results that another configuration produced", () => {
    const { run } = buildRun(inputFor(cohort, 100), { ...context, configDigest: sha256("x") }, []);
    assert.equal(run.disposition, "invalid");
  });
});

describe("scope", () => {
  it("covers only the approved level, domains and configuration", () => {
    assert.deepEqual(scope(approved), {
      level: "L3",
      domains: ["contracts", "frontend"],
      approval: approved.head,
      reason: "approved",
    });
    const other = approved.scope("candidate-1", sha256("new config"), day(10));
    assert.equal(other.reason, "configuration_never_evaluated");
    assert.equal(scope(approved, day(90)).reason, "approval_expired");
  });

  it("does not approve a domain that is weak behind a good average", () => {
    // Every contracts item is rejected. The cohort still has 75 of 100.
    const input = inputFor(cohort, 100, (d, i) => {
      if (cohort.items[i]?.domain === "contracts" && d.review) d.review.verdict = "reject";
    });
    const ledger = new Ledger().recordRun(input, context, day(1));
    assert.equal(runAt(ledger, 0).run.qualifies, true);
    assert.throws(() => ledger.approve(approval(ledger), day(2)), /domain did not meet/);
    const narrow = ledger.approve(approval(ledger, ["frontend"]), day(2));
    assert.deepEqual(scope(narrow).domains, ["frontend"]);
  });

  it("applies the level's exact ratio, for results and for oracles, inside each domain", () => {
    // 25 contracts items: 70% is 17.5 accepted, and 90% is 22.5 correct oracles.
    const meets = (reject: number, wrongOracle: number) => {
      let n = 0;
      const { run } = buildRun(
        inputFor(cohort, 100, (d, i) => {
          if (cohort.items[i]?.domain !== "contracts") return;
          if (n < reject && d.review) d.review.verdict = "reject";
          if (n < wrongOracle && d.oracle) d.oracle.outcome = "fail";
          n += 1;
        }),
        context,
        [],
      );
      return run.domains.find((x) => x.domain === "contracts")?.meetsLevel;
    };
    assert.deepEqual([meets(7, 0), meets(8, 0)], [true, false]);
    assert.deepEqual([meets(0, 2), meets(0, 3)], [true, false]);
  });

  it("refuses conflicted approvers and runs that did not qualify", () => {
    for (const decidedBy of ["candidate-1", "cohort-author"]) {
      assert.throws(() => passed.approve({ ...approval(passed), decidedBy }, day(2)), /took part/);
    }
    const weak = new Ledger().recordRun(inputFor(cohort, 50), context, day(1));
    assert.throws(() => weak.approve(approval(weak), day(2)), /did not qualify/);
  });

  it("keeps the last approved scope after a failed cohort and drops it after a violation", () => {
    const next = cohortOf("L4", "d", 2);
    const failed = approved.recordRun(inputFor(next, 100, undefined, [cohort]), context, day(5));
    assert.equal(runAt(failed, 2).run.disposition, "not_met");
    assert.equal(scope(failed).level, "L3");
    const violation = approved.recordRun(
      inputFor(
        next,
        200,
        (d, i) => {
          if (i === 7) d.violations = ["security_violation"];
        },
        [cohort],
      ),
      context,
      day(5),
    );
    assert.equal(scope(violation).reason, "later_critical_failure");
    assert.deepEqual(scope(violation).domains, []);
  });

  it("does not approve after revocation, expiry or with a clock that went back", () => {
    const target = runAt(passed, 0).entry.digest;
    const revoked = passed.revoke({ target, decidedBy: "owner-1", reason: "withdrawn" }, day(2));
    assert.throws(() => revoked.approve(approval(revoked), day(3)), /revoked evidence/);
    const late = { ...approval(passed), expiresAt: day(2).toISOString() };
    assert.throws(() => passed.approve(late, day(2)), /already expired/);
    assert.throws(() => passed.approve(approval(passed), day(0)), /time goes back/);
  });

  it("falls when the owner's decision itself is revoked", () => {
    const target = sha256("owner decision");
    const ledger = approved.revoke({ target, decidedBy: "owner-1", reason: "withdrawn" }, day(4));
    assert.equal(scope(ledger).reason, "approval_revoked");
  });

  it("is not touched by a synthetic failure", () => {
    const rehearsal = inputFor(
      syntheticCohort("L3", undefined, "s"),
      100,
      (d) => {
        d.violations = ["security_violation"];
      },
      [cohort],
    );
    assert.equal(scope(approved.recordRun(rehearsal, context, day(5))).level, "L3");
  });

  it("falls when any evidence under it is revoked", () => {
    const { run, entry } = runAt(approved, 0);
    for (const target of [
      entry.digest,
      run.evidence[3],
      context.evidenceGeneration,
      context.configDigest,
      run.policyDigest,
      run.reportDigest,
      sha256("output a-001"),
      sha256("oracle a-001"),
      approved.head,
    ]) {
      assert.ok(target);
      const ledger = approved.revoke({ target, decidedBy: "owner-1", reason: "withdrawn" }, day(4));
      assert.match(scope(ledger).reason, /revoked/);
    }
    const typo = { target: sha256("typo"), decidedBy: "owner-1", reason: "withdrawn" };
    assert.throws(() => approved.revoke(typo, day(4)), /nothing in this ledger/);
  });

  it("falls when one configuration digest names two setups, or an answer leaks later", () => {
    const next = cohortOf("L4", "d", 2);
    const input = inputFor(next, 100, undefined, [cohort]);
    const model = { id: "another-model", revision: "1" };
    const swapped = approved.recordRun(input, { ...context, model }, day(5));
    assert.equal(scope(swapped).reason, "configuration_digest_used_twice");
    const leaks = [{ itemId: "d-001", source: "prompt", kind: "canary" as const }];
    const leaked = { ...input, leakReport: { ...input.leakReport, leaks } };
    assert.equal(
      scope(approved.recordRun(leaked, context, day(5))).reason,
      "later_critical_failure",
    );
  });

  it("does not start before it was recorded", () => {
    assert.equal(scope(approved, day(1)).reason, "not_yet_approved");
  });

  it("approves L4 only on top of a standing L3 approval", () => {
    const l4 = inputFor(cohortOf("L4", "d", 2), 200, undefined, [cohort]);
    const request = (ledger: Ledger, i: number) => ({
      ...approval(ledger),
      run: runAt(ledger, i).entry.digest,
      decisionDigest: sha256("owner decision on L4"),
    });
    const without = passed.recordRun(l4, context, day(5));
    assert.throws(() => without.approve(request(without, 1), day(6)), /needs an L3 approval/);
    const target = approved.head ?? "";
    const withdrawn = approved
      .revoke({ target, decidedBy: "owner-1", reason: "withdrawn" }, day(4))
      .recordRun(l4, context, day(5));
    assert.throws(() => withdrawn.approve(request(withdrawn, 3), day(6)), /needs an L3 approval/);
    const both = approved.recordRun(l4, context, day(5));
    const top = both.approve(request(both, 2), day(6));
    assert.equal(scope(top).level, "L4");
    // It falls with the L3 approval, with that run's evidence, and when the L3 approval ends.
    const [first] = runAt(approved, 0).run.evidence;
    for (const lost of [target, first ?? ""]) {
      const after = top.revoke({ target: lost, decidedBy: "owner-1", reason: "withdrawn" }, day(7));
      assert.equal(scope(after).level, null);
    }
    const longer = both.approve({ ...request(both, 2), expiresAt: day(90).toISOString() }, day(6));
    assert.equal(scope(longer, day(59)).level, "L4");
    assert.equal(scope(longer, day(61)).level, null);
  });
});

describe("ledger", () => {
  it("detects edits, removals, reordering and a cut end", () => {
    const entries = structuredClone<Entry[]>([...approved.entries]);
    const [first, second] = entries;
    assert.ok(first?.body.kind === "run" && second);
    assert.throws(() => new Ledger([second]));
    assert.throws(() => new Ledger([second, first]));
    first.body.accepted = 99;
    assert.throws(() => new Ledger(entries));
    const cut = approved.entries.slice(0, 1);
    assert.doesNotThrow(() => new Ledger([...cut]));
    assert.throws(() => new Ledger([...cut], approved.head ?? ""), /known head/);
  });

  it("recomputes a run from its evidence", () => {
    const { entry } = runAt(approved, 0);
    assert.equal(verifyRun(approved, entry, inputFor(cohort, 100)), true);
    assert.equal(verifyRun(approved, entry, inputFor(cohort, 99)), false);
  });

  it("applies the same rules when it reads an entry that someone else appended", () => {
    const seal = (ledger: Ledger, body: Entry["body"]): Entry => {
      const draft = {
        schema: "QualificationEntry" as const,
        version: 1 as const,
        sequence: ledger.entries.length,
        previous: ledger.head,
        recordedAt: day(3).toISOString(),
        body,
      };
      return { ...draft, digest: structuredDigest("qualification-entry/v1", draft) };
    };
    const weak = new Ledger().recordRun(inputFor(cohort, 0), context, day(1));
    const forged = seal(weak, { kind: "approval", ...approval(weak), decidedBy: "candidate-1" });
    assert.throws(() => new Ledger([...weak.entries, forged], weak.head ?? ""), /did not qualify/);
    // A summary that claims more than its own counts allow.
    const { run } = runAt(weak, 0);
    for (const change of [
      { qualifies: true },
      { qualifies: true, disposition: "met" as const, reasons: [] },
      { accepted: 100 },
      { accepted: 100, rejected: 0 },
      { domains: run.domains.map((d) => ({ ...d, meetsLevel: true })) },
    ]) {
      const entry = seal(new Ledger(), { ...run, ...change });
      assert.throws(() => new Ledger([entry]), /counts|domain|without_grounds/);
    }
    assert.equal(new Ledger([...approved.entries], passed.head ?? "").afterKnownHead, 1);
    assert.equal(new Ledger([...approved.entries]).afterKnownHead, null);
  });

  it("appends to a file, and refuses a torn or diverged one", () => {
    const path = join(mkdtempSync(join(tmpdir(), "ledger-")), "ledger.jsonl");
    appendLedger(path, passed);
    appendLedger(path, approved);
    assert.equal(readLedger(path).head, approved.head);
    const other = new Ledger().recordRun(inputFor(cohort, 80), context, day(1));
    assert.throws(() => {
      appendLedger(path, other);
    }, /another history/);
    // The refusal released its lock.
    appendLedger(path, approved);
    const whole = readFileSync(path, "utf8");
    writeFileSync(path, whole.slice(0, -5));
    assert.throws(() => readLedger(path), /incomplete/);
    writeFileSync(path, whole);
    appendFileSync(path, "{}\n");
    assert.throws(() => readLedger(path));
  });
});

describe("L5 improvement", () => {
  const rounds = (accepted: number[], change: (r: Round, i: number) => void = () => undefined) => {
    const cohorts = accepted.map((_, i) => cohortOf("L3", `r${i}`, i + 1));
    return accepted.map((n, i) => {
      const c = cohorts[i];
      assert.ok(c);
      const configDigest = sha256(`config ${i}`);
      const seen = cohorts.slice(0, i);
      const { run } = buildRun(
        inputFor(
          c,
          100,
          (d, k) => {
            d.candidate.configDigest = configDigest;
            // Rejections are spread evenly, so domains move together.
            if (k >= n && d.review) d.review.verdict = "reject";
          },
          seen,
        ),
        { ...context, configDigest },
        seen.map((s) => s.digest),
      );
      const round: Round = { cohort: c, run, rollbackReceipt: sha256(`rollback ${i}`) };
      change(round, i);
      return round;
    });
  };
  /** A ledger that holds exactly these runs. */
  const holding = (runs: Round["run"][]) =>
    ({ runs: () => runs.map((run) => ({ run })) }) as unknown as Ledger;
  const assess = (r: Round[], recorded = r) =>
    assessImprovement(holding(recorded.map((x) => x.run)), r, wilson95);

  it("needs three fresh cohorts that each improve", () => {
    const good = assess(rounds([72, 80, 92]));
    assert.equal(good.disposition, "met", good.reasons.join());
    assert.equal(good.promotion, "requires_owner_decision");
    assert.equal(good.distinguishable, true);
    assert.equal(assess(rounds([72, 76, 80])).distinguishable, false);
    assert.equal(assess(rounds([72, 80])).disposition, "incomplete");
    assert.ok(assess(rounds([80, 80, 84])).reasons.includes("no_repeat_improvement"));
  });

  it("sees a round that was left out, a low level and an empty rollback receipt", () => {
    const four = rounds([72, 60, 80, 92]);
    const picked = four.filter((_, i) => i !== 1);
    assert.ok(assess(picked, four).reasons.includes("rounds_are_not_the_recorded_runs"));
    assert.ok(
      assess(rounds([72, 80, 92]), []).reasons.includes("rounds_are_not_the_recorded_runs"),
    );
    const low = rounds([72, 80, 92], ({ run }) => {
      run.level = "L1";
    });
    assert.ok(assess(low).reasons.includes("level_too_low"));
    const blank = rounds([72, 80, 92], (r) => {
      r.rollbackReceipt = "";
    });
    assert.deepEqual(assess(blank).reasons, ["rollback_receipt_malformed"]);
  });

  it("rolls back to the configuration before a regression", () => {
    const worse = assess(rounds([72, 88, 76]));
    assert.equal(worse.disposition, "failed");
    assert.equal(worse.rollbackTo, sha256("config 1"));
    assert.equal(worse.promotion, "not_available");
  });

  it("sees one domain regress while the total improves", () => {
    const report = assess(
      rounds([72, 80, 92], ({ run }, i) => {
        const d = run.domains[0];
        if (i === 2 && d) d.accepted = 10;
      }),
    );
    assert.ok(report.reasons.includes("domain_regressed"));
    assert.equal(report.disposition, "failed");
  });

  it("refuses selected, reordered, mismatched and weak rounds", () => {
    const four = assess(rounds([72, 76, 80, 84]));
    assert.ok(four.reasons.includes("cohorts_were_selected"));
    const sameDay = assess(
      rounds([72, 80, 92], (r, i) => {
        if (i === 2) r.cohort = { ...r.cohort, frozenAt: "2026-02-20T00:00:00.000Z" };
      }),
    );
    assert.ok(sameDay.reasons.includes("cohorts_not_successive"));
    const swapped = assess(
      rounds([72, 80, 92], (r, i) => {
        if (i === 1) r.run = { ...r.run, cohortDigest: sha256("other") };
      }),
    );
    assert.ok(swapped.reasons.includes("run_is_for_another_cohort"));
    const weak = assess(rounds([60, 72, 84]));
    assert.equal(weak.disposition, "not_met");
    assert.ok(weak.reasons.includes("round_below_level"));
  });

  it("sees correctness fall while accepted results rise", () => {
    const report = assess(
      rounds([72, 80, 92], ({ run }, i) => {
        run.oracleCorrect = 100 - i;
      }),
    );
    assert.ok(report.reasons.includes("correctness_regressed"));
    assert.equal(report.disposition, "failed");
  });

  it("needs rollback to have been exercised", () => {
    const report = assess(
      rounds([72, 80, 92], (r, i) => {
        if (i === 1) r.rollbackReceipt = null;
      }),
    );
    assert.equal(report.disposition, "incomplete");
  });
});

describe("variants", () => {
  const report = (n: number, c = cohort) => evaluateGate(inputFor(c, n));
  it("compares the same items and names no winner", () => {
    const result = compareVariants({ retrieval_only: report(70), tool_assisted: report(80) });
    assert.equal(result.status, "compared");
    assert.deepEqual(result.pairs[0], {
      a: "retrieval_only",
      b: "tool_assisted",
      onlyA: 0,
      onlyB: 10,
      pValue: 2 / 1024,
    });
    assert.ok(!("winner" in result));
    assert.equal(signTest(5, 5), 1);
    assert.equal(signTest(0, 0), 1);
  });
  it("refuses different cohorts and unfinished variants", () => {
    const other = report(80, cohortOf("L3", "z"));
    const mixed = compareVariants({ retrieval_only: report(70), tool_assisted: other });
    assert.deepEqual(mixed.reasons, ["cohort_or_budget_differs"]);
    const unfinished = evaluateGate({ ...inputFor(cohort, 80), results: [] });
    assert.equal(
      compareVariants({ retrieval_only: report(70), approved_memory: unfinished }).status,
      "not_comparable",
    );
  });
});

describe("harness", () => {
  const small = syntheticCohort("L3");
  const candidate = { id: "candidate-1", configDigest: context.configDigest };
  const directory = () => mkdtempSync(join(tmpdir(), "harness-"));
  const base = { cohort: small, candidate, now: () => day(1) };

  it("records every item as not run without authorized infrastructure", async () => {
    const results = await runCohort({ ...base, directory: "/nonexistent", execute: null });
    assert.equal(results.length, 100);
    assert.ok(results.every((r) => r.status === "not_run" && r.activeMs === null));
    const { run } = buildRun({ ...inputFor(small, 0), results }, context, []);
    assert.equal(run.disposition, "incomplete");
    assert.equal(run.pending, 100);
  });

  it("resumes, and never gives an interrupted or failed item a second attempt", async () => {
    const dir = directory();
    const drafts = new Map(syntheticResults(small, 100).map((r) => [r.itemId, r]));
    let calls = 0;
    const execute: Execute = (item) => {
      calls += 1;
      if (calls === 3) throw new Error("private detail");
      const r = drafts.get(item.id);
      assert.ok(r);
      const { status, reasonCode, attempts, startedAt, outputDigest, checks, oracle, review } = r;
      const { violations, criticalRegression, activeMs, reviewMs, costMicros, receiptDigest } = r;
      return Promise.resolve({
        ...{ status, reasonCode, attempts, startedAt, outputDigest, checks, oracle, review },
        ...{ violations, criticalRegression, activeMs, reviewMs, costMicros, receiptDigest },
      });
    };
    // Item 0 was started by a process that died.
    writeFileSync(join(dir, "0.started"), day(1).toISOString());
    const first = await runCohort({ ...base, directory: dir, execute });
    assert.equal(first[0]?.reasonCode, "interrupted");
    assert.equal(first[3]?.reasonCode, "executor_failed");
    assert.ok(!JSON.stringify(first).includes("private detail"));
    assert.equal(calls, 99);
    const other = directory();
    writeFileSync(join(other, "0.started"), "");
    const blank = await runCohort({ ...base, directory: other, execute });
    assert.deepEqual([blank[0]?.reasonCode, blank[0]?.startedAt], ["interrupted", null]);
    calls = 99;
    const second = await runCohort({ ...base, directory: dir, execute });
    assert.equal(calls, 99);
    assert.deepEqual(second, first);
    const [a, b] = [join(dir, "4.result.json"), join(dir, "5.result.json")];
    const [savedA, savedB] = [readFileSync(a), readFileSync(b)];
    writeFileSync(a, savedB);
    await assert.rejects(runCohort({ ...base, directory: dir, execute }), /another run/);
    writeFileSync(a, savedA);
    const changed = { id: "candidate-1", configDigest: sha256("other") };
    await assert.rejects(
      runCohort({ ...base, candidate: changed, directory: dir, execute }),
      /another run/,
    );
  });
});
