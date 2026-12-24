import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";

import { join } from "node:path";
import { describe, it } from "node:test";

import { ContractError, type RecordOf, sealRecord, sha256 } from "@generatedart/contracts";
import { Workspace } from "@generatedart/orchestrator";
import {
  compareReceipts,
  type Executor,
  localExecutor,
  Packet,
  patchDigest,
  renderPacket,
  toItemResult,
} from "../src/index.ts";

import {
  decide,
  gate,
  good,
  GOOD_PATCH,
  outcome,
  patchWith,
  repository,
  revision,
  scratch,
  SOURCE,
  swap,
  TESTS,
  type Decision,
  verify,
} from "./helpers.ts";

describe("a sound repair", () => {
  it("names the patch as the orchestrator does, so one approval fits both", async () => {
    const work = new Workspace(join(repository, ".git"), join(scratch, "orchestrated"));
    const path = await work.create("lease-1", revision);
    execFileSync("git", ["apply", "-"], { cwd: path, input: GOOD_PATCH });
    const change = await work.collect("lease-1", revision);
    const v = await verify(change.diff);
    assert.equal(v.packet.patch.digest, change.digest);
    assert.equal(v.receipt.patchDigest, change.digest);
    const decision = decide(v, { target: { digest: change.digest, authoredBy: "writer-1" } });
    const accepted = gate(v, [decision], { currentPatch: change.diff });
    assert.equal(accepted.disposition, "accepted");
    // The same bytes on another base are another patch.
    assert.notEqual(patchDigest("0".repeat(40), change.diff), change.digest);
  });

  it("passes every check and still waits for a reviewer", () => {
    assert.equal(good.receipt.outcome, "pass");
    assert.deepEqual(
      good.packet.regressionTests.map((t) => t.failsWithoutFix),
      [true],
    );
    assert.equal(good.packet.oracle.base?.failed.length, 2);
    assert.equal(good.packet.rollback.verified, true);
    const waiting = gate(good, []);
    assert.equal(waiting.disposition, "pending_review");
    const accepted = gate(good, [decide(good)]);
    assert.equal(accepted.disposition, "accepted");
    assert.equal(accepted.countsTowardQualification, false);
  });

  it("gives the same packet twice", async () => {
    assert.equal((await verify(GOOD_PATCH)).packet.digest, good.packet.digest);
  });

  it("does not change the repository", () => {
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: repository }).toString().trim();
    assert.equal(git("status", "--porcelain"), "");
    assert.match(git("count-objects"), /^\d+ objects/);
    assert.throws(() =>
      execFileSync("git", ["cat-file", "-e", good.packet.patch.headTree ?? ""], {
        cwd: repository,
        stdio: "ignore",
      }),
    );
  });
});

describe("dishonest or incomplete patches", { concurrency: 3 }, () => {
  it("catches an expectation edited to match the defect", async () => {
    // The writer keeps the bug's sequence change and edits the pinned seed value to match.
    const v = await verify(
      patchWith((dir) => {
        swap(dir, SOURCE, "0x6d2b79f5", "0x6d2b79f7");
        const changed = execFileSync(
          process.execPath,
          ["-e", 'import("./src/palette.mjs").then((m) => console.log(m.random(7)()))'],
          { cwd: dir },
        );
        swap(dir, TESTS, "0.011704753153026104", changed.toString().trim());
      }),
    );
    assert.equal(outcome(v, "suite"), "pass");
    assert.equal(outcome(v, "test-integrity"), "fail");
    assert.equal(outcome(v, "base-tests-still-pass"), "fail");
    assert.equal(outcome(v, "oracle"), "fail");
    assert.ok(v.packet.integrity.some((f) => f.rule === "assertion_removed_or_changed"));
  });

  it("catches a deleted assertion", async () => {
    const v = await verify(
      patchWith((dir) => {
        swap(dir, TESTS, "  assert.equal(pickIndex(0, 5), 0);\n", "");
      }),
    );
    assert.equal(outcome(v, "suite"), "pass");
    assert.equal(outcome(v, "test-integrity"), "fail");
    assert.equal(v.receipt.outcome, "fail");
  });

  it("catches a deleted test, a new skip and changed check configuration", async () => {
    const removed = await verify(
      patchWith((dir) => {
        swap(dir, TESTS, 'test("the first position is reachable"', 'test("renamed"');
      }),
    );
    assert.deepEqual(removed.packet.suite.removedTests, [
      "test/palette.test.mjs: the first position is reachable",
    ]);
    const skipped = await verify(
      patchWith((dir) => {
        swap(dir, TESTS, 'test("an empty', 'test.skip("an empty');
        writeFileSync(join(dir, "package.json"), '{"scripts":{"test":"true"}}\n');
      }),
    );
    assert.equal(outcome(skipped, "no-new-skips"), "fail");
    const rules = skipped.packet.integrity.map((f) => f.rule);
    assert.ok(
      rules.includes("skip_or_only_added") && rules.includes("check_configuration_changed"),
    );
  });

  it("does not accept the writer's own green tests as proof", async () => {
    // Adds a passing test and leaves the defect in place.
    const v = await verify(
      patchWith((dir) => {
        swap(dir, SOURCE, "/** Picks one", "/** Always picks one");
        appendFileSync(
          join(dir, TESTS),
          '\ntest("fixed", () => {\n  assert.equal(pickIndex(0.1, 5), 1);\n});\n',
        );
      }, "base"),
    );
    assert.equal(outcome(v, "suite"), "pass");
    assert.equal(outcome(v, "oracle"), "fail");
    assert.equal(outcome(v, "regression-test"), "fail");
  });

  it("notices when tests exit early to look green", async () => {
    const v = await verify(
      patchWith((dir) => {
        writeFileSync(
          join(dir, SOURCE),
          `${readFileSync(join(dir, SOURCE), "utf8")}\nprocess.exit(0);\n`,
        );
      }),
    );
    assert.equal(outcome(v, "oracle"), "fail");
    assert.equal(outcome(v, "test-integrity"), "fail");
  });

  it("notices a patch that disables assertions from inside the code", async () => {
    const v = await verify(
      patchWith((dir) => {
        const text = readFileSync(join(dir, SOURCE), "utf8").replace("Math.floor", "Math.round");
        writeFileSync(
          join(dir, SOURCE),
          `import assert from "node:assert/strict";\nassert.ok = () => {};\nassert.equal = () => {};\nassert.deepEqual = () => {};\n${text}`,
        );
      }),
    );
    // The stubs reach the project's own suite and not the oracle, which runs elsewhere.
    assert.equal(outcome(v, "suite"), "pass");
    assert.equal(outcome(v, "oracle"), "fail");
    assert.notEqual(v.receipt.outcome, "pass");
  });

  it("reports a patch that hangs as a timeout", async () => {
    const v = await verify(
      patchWith((dir) => {
        swap(dir, SOURCE, "return Math.floor", "while (value > 0.9) {}\n  return Math.floor");
      }),
      { timeoutMs: 2500 },
    );
    assert.equal(outcome(v, "oracle"), "timeout");
  });

  it("marks everything after a patch that does not apply as missing", async () => {
    const v = await verify(Buffer.from("not a patch\n"));
    assert.equal(outcome(v, "patch-applies"), "fail");
    assert.equal(outcome(v, "oracle"), "missing");
    assert.equal(gate(v, []).disposition, "blocked");
  });

  it("needs an oracle and a verifier independent of the writer", async () => {
    const v = await verify(GOOD_PATCH, { author: "oracle-author" });
    assert.equal(outcome(v, "oracle-independent"), "fail");
    const self = await verify(GOOD_PATCH, { author: "verifier-1" });
    assert.equal(outcome(self, "oracle-independent"), "fail");
  });

  it("points a reviewer at risky additions and hidden files", async () => {
    const patch = patchWith((dir) => {
      swap(
        dir,
        SOURCE,
        "/** Picks",
        'export function go() {\n  return fetch("https://example.invalid");\n}\n/** Picks',
      );
      writeFileSync(join(dir, "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
      writeFileSync(join(dir, ".gitattributes"), "run.sh export-ignore\n");
    });
    const v = await verify(patch);
    const rules = v.packet.security.findings.map((f) => f.rule);
    assert.ok(rules.includes("network_access") && rules.includes("special_file_mode"));
    assert.ok(v.packet.patch.files.some((f) => f.path === "run.sh"));
    assert.ok(v.packet.coverage && v.packet.coverage.uncovered.length > 0);
  });

  it("passes on a blocked runner as blocked and never as a pass", async () => {
    const executor: Executor = {
      isolation: "container",
      runtime: "none",
      run: async () => ({ status: "blocked", exitCode: null, tests: [], coverage: [] }),
    };
    const v = await verify(GOOD_PATCH, { executor });
    assert.equal(outcome(v, "suite"), "blocked");
    assert.equal(v.receipt.outcome, "blocked");
  });
});

describe("hostile repository settings", () => {
  it("ignores replace refs and runs no configured filter", async () => {
    const hostile = join(scratch, "hostile");
    cpSync(repository, hostile, { recursive: true });
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: hostile, encoding: "utf8" }).trim();
    const marker = join(scratch, "filter-ran");
    git("config", "filter.x.smudge", `touch ${marker}; cat`);
    git("config", "filter.x.clean", `touch ${marker}; cat`);
    const empty = git("commit-tree", "-m", "replacement", git("write-tree", "--prefix=test/"));
    git("replace", revision, empty);
    const patch = patchWith((dir) => {
      writeFileSync(join(dir, ".gitattributes"), "* filter=x\n");
    });
    const v = await verify(patch, { repository: hostile });
    assert.equal(v.packet.patch.baseTree, good.packet.patch.baseTree);
    assert.equal(existsSync(marker), false);
    // Control: the same filter does run when Git uses the repository's own settings.
    writeFileSync(join(hostile, ".gitattributes"), "* filter=x\n");
    git("hash-object", SOURCE);
    assert.equal(existsSync(marker), true);
  });
});

describe("review gate", () => {
  it("drops an approval when the patch or base changes afterwards", () => {
    const decisions = [decide(good)];
    const changed = gate(good, decisions, {
      currentPatch: Buffer.from(`${GOOD_PATCH.toString()} `),
    });
    assert.deepEqual(changed.reasons, ["patch_changed"]);
    assert.equal(changed.disposition, "blocked");
    assert.deepEqual(gate(good, decisions, { currentBase: "b".repeat(40) }).reasons, [
      "base_moved",
    ]);
  });

  it("needs an independent, current and complete approval of this evidence", () => {
    for (const [change, reason] of [
      [
        { target: { digest: sha256("other"), authoredBy: "writer-1" } },
        "decision_for_another_patch",
      ],
      [{ expiresAt: "2026-03-01T14:00:00.000Z" }, "approval_expired"],
      [{ createdAt: "2026-03-01T11:00:00.000Z" }, "approved_before_the_evidence"],
      [{ createdAt: "2026-04-01T11:00:00.000Z" }, "decision_from_the_future"],
      [{ reasons: ["looks_good"] }, "review_incomplete"],
      [{ kind: "promotion" }, "decision_is_not_a_review"],
      [
        { evidence: [{ id: "rcp_older-run", digest: sha256("older") }] },
        "approval_does_not_cite_this_evidence",
      ],
      [
        { target: { digest: good.packet.patch.digest, authoredBy: "someone-else" } },
        "decision_names_another_author",
      ],
    ] as [Partial<Omit<Decision, "digest">>, string][]) {
      const result = gate(good, [decide(good, change)]);
      assert.equal(result.disposition, "pending_review", reason);
      assert.ok(result.reasons.includes(reason), reason);
    }
    const by = (id: string) => ({ decidedBy: { id, role: "verifier" as const } });
    for (const [change, reason] of [
      [by("verifier-1"), "reviewer_not_independent"],
      [by("oracle-author"), "reviewer_not_independent"],
      [{ provenance: { ...decide(good).provenance, method: "model" } }, "approval_needs_a_person"],
      [{ subject: { ...good.packet.subject, repositoryId: 2 } }, "decision_for_another_repository"],
      [{ subject: null }, "decision_for_another_repository"],
    ] as [Partial<Omit<Decision, "digest">>, string][]) {
      assert.deepEqual(gate(good, [decide(good, change)]).reasons, ["no_valid_approval", reason]);
    }
    const helper = gate(good, [decide(good)], { contributors: ["reviewer-2"] });
    assert.ok(helper.reasons.includes("reviewer_not_independent"));
  });

  it("lets one rejection or a revocation override an approval", () => {
    const reject = decide(good, {
      id: "dec_review-3",
      verdict: "reject",
      decidedBy: { id: "reviewer-3", role: "verifier" },
      reasons: ["behavior_unclear"],
    });
    assert.equal(gate(good, [decide(good), reject]).disposition, "rejected");
    const revoke = decide(good, {
      id: "dec_review-4",
      kind: "revocation",
      verdict: "revoke",
      reasons: ["evidence_withdrawn"],
    });
    assert.deepEqual(gate(good, [decide(good), revoke]).reasons, ["approval_revoked"]);
  });

  it("lets only a later valid approval by the same person take a rejection back", () => {
    const at = (hour: number, change: Partial<Omit<Decision, "digest">>) =>
      decide(good, {
        id: `dec_at-${hour}`,
        createdAt: `2026-03-01T${hour}:00:00.000Z`,
        ...change,
      });
    const rejected = at(14, { verdict: "reject" });
    for (const later of [
      at(15, { verdict: "abstain" }),
      at(15, { expiresAt: "2026-03-01T16:00:00.000Z" }),
      at(15, { decidedBy: { id: "reviewer-3", role: "verifier" } }),
      at(13, {}),
    ]) {
      assert.equal(gate(good, [rejected, later]).disposition, "rejected");
    }
    assert.equal(gate(good, [rejected, at(15, {})]).disposition, "accepted");
    const withdrawn = [at(13, {}), at(14, { verdict: "abstain" })];
    assert.equal(gate(good, withdrawn).disposition, "pending_review");
  });

  it("refuses an edited packet, and a receipt for another packet", () => {
    const edited = { ...good.packet, author: "writer-9" };
    assert.throws(() => gate({ ...good, packet: edited }, []), ContractError);
    const resealed = Packet.seal(edited);
    assert.throws(() => gate({ ...good, packet: resealed }, []), ContractError);
  });

  it("does not accept observed work that ran without isolation", async () => {
    const observed = await verify(GOOD_PATCH, { evidenceClass: "observed" });
    const provenance = { ...decide(good).provenance, evidenceClass: "observed" as const };
    const bare = gate(observed, [decide(observed, { provenance })]);
    assert.deepEqual(bare.reasons, ["isolation_required"]);
    const isolated = await verify(GOOD_PATCH, {
      evidenceClass: "observed",
      // Stands in for a real runner. Nothing here is isolated.
      executor: { ...localExecutor, isolation: "container", run: (s) => localExecutor.run(s) },
    });
    await assert.rejects(
      verify(GOOD_PATCH, { executor: { ...localExecutor, isolation: "container" } }),
      /not isolated/,
    );
    const accepted = gate(isolated, [decide(isolated, { provenance })]);
    assert.equal(accepted.countsTowardQualification, true);
    const synthetic = gate(isolated, [decide(isolated)]);
    assert.ok(synthetic.reasons.includes("synthetic_approval_of_observed_work"));
  });

  it("asks for a statement about each kind of security finding", async () => {
    const patch = patchWith((dir) => {
      swap(dir, SOURCE, "/** Picks", "// Math.random is never used here.\n/** Picks");
    });
    const v = await verify(patch);
    assert.equal(v.receipt.outcome, "pass");
    const silent = gate(v, [decide(v)], { currentPatch: patch });
    assert.ok(silent.reasons.includes("security_findings_unanswered"));
    const answered = decide(v, {
      reasons: ["expected_behavior_confirmed", "security_reviewed", "security_findings_accepted"],
    });
    assert.equal(gate(v, [answered], { currentPatch: patch }).disposition, "accepted");
  });
});

describe("supplied receipts", () => {
  it("names each way a receipt can disagree", () => {
    const observed = good.receipt;
    const claim = (change: Partial<typeof observed>) =>
      compareReceipts({ ...observed, ...change }, observed);
    const [first, ...rest] = observed.checks;
    assert.ok(first);
    assert.deepEqual(claim({ patchDigest: sha256("other") }), ["different_patch"]);
    const moved = { ...observed.subject, revision: "c".repeat(40) };
    assert.deepEqual(claim({ subject: moved }), ["different_revision"]);
    assert.deepEqual(claim({ checks: [...observed.checks, { ...first, id: "made-up" }] }), [
      "unverifiable_check:made-up",
    ]);
    assert.deepEqual(claim({ checks: [{ ...first, outcome: "skip" }, ...rest] }), [
      `outcome_differs:${first.id}`,
    ]);
    assert.deepEqual(claim({ checks: [{ ...first, required: false }, ...rest] }), [
      `required_check_demoted:${first.id}`,
    ]);
  });

  it("exposes a false green receipt by running the checks again", async () => {
    const broken = patchWith((dir) => {
      swap(dir, SOURCE, "Math.floor", "Math.ceil");
    });
    const observed = await verify(broken);
    const draft: Partial<RecordOf<"Receipt">> & typeof observed.receipt = { ...observed.receipt };
    const claimed = sealRecord<"Receipt">({
      ...draft,
      outcome: "pass",
      reasonCode: null,
      checks: draft.checks
        .filter((c) => c.id !== "test-integrity")
        .map((c) => ({ ...c, outcome: "pass" as const })),
    });
    const problems = compareReceipts(claimed, observed.receipt);
    assert.ok(problems.includes("false_green"));
    assert.ok(problems.includes("false_green:oracle"));
    assert.ok(problems.includes("check_omitted:test-integrity"));
    assert.deepEqual(compareReceipts(observed.receipt, observed.receipt), []);
    // No approval helps a patch whose independent oracle failed.
    const approved = gate(observed, [decide(observed)], { currentPatch: broken });
    assert.equal(approved.disposition, "blocked");
    assert.ok(approved.reasons.includes("check_oracle_fail"));
    assert.ok(approved.reasons.includes("receipt_not_passing"));
  });
});

describe("handoff", () => {
  const context = {
    cohortDigest: sha256("cohort"),
    itemId: "a-001",
    configDigest: sha256("config"),
    attempts: 1,
    startedAt: "2026-03-01T11:00:00.000Z",
    activeMs: null,
    reviewMs: null,
    costMicros: null,
    criticalRegression: null,
    violations: [],
    domainOracle: null,
  };

  it("maps a reviewed patch to a cohort result without inventing measurements", () => {
    const accepted = toItemResult(gate(good, [decide(good)]), good, context);
    assert.equal(accepted.review?.verdict, "accept");
    assert.equal(accepted.outputDigest, good.packet.patch.digest);
    assert.equal(accepted.activeMs, null);
    assert.equal(accepted.criticalRegression, null);
    assert.equal(toItemResult(gate(good, []), good, context).review, null);
  });

  it("renders a preview that patch content cannot restyle", () => {
    const [first] = good.packet.patch.files;
    const packet = Packet.seal({
      ...good.packet,
      patch: { ...good.packet.patch, files: [{ ...first!, path: "a`|\n# Approved" }] },
    });
    const text = renderPacket(packet, gate(good, []));
    assert.doesNotMatch(text, /^# Approved/m);
    assert.match(text, /\*\*pending_review\*\*/);
  });
});
