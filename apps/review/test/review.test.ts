import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { ContractError, type RecordOf, sealRecord, sha256 } from "@generatedart/contracts";
import {
  compareReceipts,
  disposePatch,
  type Executor,
  type GateInput,
  importDirectory,
  localExecutor,
  Packet,
  renderPacket,
  toItemResult,
  type Verification,
  verifyPatch,
  type VerifyInput,
} from "../src/index.ts";

const FIXTURE = fileURLToPath(new URL("../fixtures/tasks/pick-index", import.meta.url));
const GOOD_PATCH = readFileSync(join(FIXTURE, "fix.patch"));
const task = JSON.parse(readFileSync(join(FIXTURE, "task.json"), "utf8")) as {
  expectationChangesAllowed: string[];
};
const SOURCE = "src/palette.mjs";
const TESTS = "test/palette.test.mjs";
const NOW = new Date("2026-03-01T12:00:00.000Z");
const LATER = new Date("2026-03-02T00:00:00.000Z");

let scratch = "";
let repository = "";
let revision = "";
let good: Verification;
let copies = 0;

before(async () => {
  scratch = mkdtempSync(join(tmpdir(), "gart-review-test-"));
  repository = join(scratch, "repo");
  revision = importDirectory(join(FIXTURE, "base"), repository);
  good = await verify(GOOD_PATCH);
});
after(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function verify(patch: Uint8Array, change: Partial<VerifyInput> = {}): Promise<Verification> {
  return verifyPatch({
    repository,
    subject: { repositoryId: 1, repository: "synthetic/pick-index", revision },
    patch,
    task,
    oracleDirectory: join(FIXTURE, "oracle"),
    author: "writer-1",
    verifier: "verifier-1",
    executor: localExecutor,
    evidenceClass: "synthetic",
    project: "synthetic",
    now: () => NOW,
    ...change,
  });
}

/** The good patch plus further edits, as one patch from the base. */
function patchWith(edit: (dir: string) => void, from: "good" | "base" = "good"): Uint8Array {
  const dir = join(scratch, `edit-${(copies += 1)}`);
  cpSync(repository, dir, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
  if (from === "good") execFileSync("git", ["apply", "-"], { cwd: dir, input: GOOD_PATCH });
  edit(dir);
  git("add", "--all");
  return git("diff", "--cached", "--binary", "HEAD");
}
function swap(dir: string, path: string, find: string, replace: string): void {
  const text = readFileSync(join(dir, path), "utf8");
  assert.ok(text.includes(find), `fixture lost: ${find}`);
  writeFileSync(join(dir, path), text.replace(find, replace));
}
const outcome = (v: Verification, id: string) => v.packet.checks.find((c) => c.id === id)?.outcome;

type Decision = RecordOf<"Decision">;
function decide(v: Verification, change: Partial<Omit<Decision, "digest">> = {}): Decision {
  return sealRecord<"Decision">({
    schema: "Decision",
    schemaVersion: 1,
    id: "dec_review-1",
    project: "synthetic",
    classification: "internal",
    policyVersion: "review-1",
    createdAt: "2026-03-01T13:00:00.000Z",
    provenance: {
      producer: "reviewer-2",
      method: "human",
      evidenceClass: "synthetic",
      derivedFrom: [],
    },
    subject: v.packet.subject,
    kind: "review",
    verdict: "approve",
    target: { digest: v.packet.patch.digest, authoredBy: "writer-1" },
    decidedBy: { id: "reviewer-2", role: "verifier" },
    reasons: ["expected_behavior_confirmed", "security_reviewed"],
    evidence: [{ id: v.receipt.id, digest: v.receipt.digest }],
    expiresAt: null,
    ...change,
  });
}
const gate = (v: Verification, decisions: Decision[], change: Partial<GateInput> = {}) =>
  disposePatch({
    packet: v.packet,
    receipt: v.receipt,
    currentPatch: GOOD_PATCH,
    currentBase: revision,
    decisions,
    contributors: [],
    now: LATER,
    ...change,
  });

describe("a sound repair", () => {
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
    assert.equal(outcome(v, "oracle"), "pass");
    // The oracle looks green, and its seeded defects show that it no longer tests anything.
    assert.notEqual(outcome(v, "oracle-sensitivity"), "pass");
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
      executor: { ...localExecutor, isolation: "container" },
    });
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
