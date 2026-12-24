import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, it } from "node:test";
import { inspect } from "node:util";
import { serializeRecord, type Sha256, validateRecord } from "@generatedart/contracts";
import {
  type ActionQuery,
  denyAll,
  gateDigest,
  type Orchestrator,
  scopesOverlap,
  topologicalOrder,
  type Verifier,
} from "../src/index.ts";
import { Bench, isCode, LEASE_MS, PASS, propose, stateOf, verified, write } from "./support.ts";

/** Waits until a condition set by concurrent work holds. */
const until = async (condition: () => boolean) => {
  while (!condition()) await new Promise((resolve) => setImmediate(resolve));
};

let b: Bench;
let o: Orchestrator;
beforeEach(async () => {
  b = new Bench();
  o = await b.open();
});
afterEach(() => {
  o.close();
  b.close();
});
const reopen = async () => {
  o.close();
  o = await b.open();
};

describe("task graph", () => {
  it("orders dependencies and rejects cycles and unknown tasks", async () => {
    const order = topologicalOrder(
      new Map([
        ["c", ["b"]],
        ["a", []],
        ["b", ["a"]],
      ]),
    );
    assert.deepEqual(order, ["a", "b", "c"]);
    await assert.rejects(
      o.addTasks([
        b.reader("aaa", { dependsOn: ["tsk_bbb"] }),
        b.reader("bbb", { dependsOn: ["tsk_aaa"] }),
      ]),
      isCode("cycle"),
    );
    await assert.rejects(
      o.addTasks([b.reader("aaa", { dependsOn: ["tsk_zzz"] })]),
      isCode("unknown_dependency"),
    );
    assert.deepEqual(o.status(), [], "nothing is stored from a rejected graph");
  });

  it("runs a dependent only after its dependency is done", async () => {
    await o.addTasks([b.reader("one"), b.reader("two", { dependsOn: ["tsk_one"] })]);
    await assert.rejects(o.acquire("tsk_two", "reader-1"), isCode("not_ready"));
    await o.submit(await o.acquire("tsk_one", "reader-1"), PASS);
    assert.deepEqual(
      o.ready().map((t) => t.id),
      ["tsk_two"],
    );
  });

  it("holds a gated task until an owner opens the gate, and again once that expires", async () => {
    await o.addTasks([b.reader("one", { gates: ["rights_cleared"] })]);
    assert.deepEqual(o.status()[0]?.waitingFor, ["gate:rights_cleared"]);
    const digest = gateDigest("synthetic", "rights_cleared");
    const open = {
      kind: "policy",
      decidedBy: { id: "owner-1", role: "owner" },
      expiresAt: new Date(b.now + 1000).toISOString(),
    } as const;
    assert.throws(() => {
      o.decideGate("rights_cleared", b.decision(digest, { kind: "policy" }));
    }, isCode("not_approved"));
    assert.throws(() => {
      o.decideGate("other_gate", b.decision(digest, open));
    }, isCode("wrong_target"));
    o.decideGate("rights_cleared", b.decision(digest, open));
    assert.equal(o.ready().length, 1);
    b.now += 1000;
    assert.equal(o.ready().length, 0);
  });

  it("lets an owner close a gate, which also stops work already under way", async () => {
    const digest = gateDigest("synthetic", "rights_cleared");
    const owner = { decidedBy: { id: "owner-1", role: "owner" } } as const;
    const decide = (verdict: "approve" | "reject" | "revoke") => {
      const kind = verdict === "revoke" ? "revocation" : "policy";
      const decision = b.decision(digest, { ...owner, kind, verdict });
      o.decideGate("rights_cleared", decision);
      return decision;
    };
    const gated = { gates: ["rights_cleared"] };
    await o.addTasks([b.task("one", gated), b.task("two", { ...gated, fileScopes: ["docs/"] })]);
    await o.addTasks([b.reader("three", { ...gated, requiresReview: true })]);
    const opened = decide("approve");
    const patch = await propose(o, "tsk_one", { "src/a.txt": "x\n" });
    o.review("tsk_one", b.decision(patch));
    const read = await o.submit(await o.acquire("tsk_three", "reader-1"), PASS);
    const lease = await o.acquire("tsk_two", "writer-2");
    write(lease.worktree, { "docs/c.txt": "x\n" });

    decide("revoke");
    assert.throws(() => {
      o.decideGate("rights_cleared", opened);
    }, isCode("wrong_target"));
    assert.throws(() => o.renew(lease), isCode("not_ready"));
    const { receipt } = await o.submit(lease, PASS);
    assert.deepEqual([receipt.outcome, receipt.reasonCode], ["incomplete", "gate_closed"]);
    assert.deepEqual(o.status().find((t) => t.id === "tsk_two")?.failures, 0);
    await assert.rejects(o.acquire("tsk_two", "writer-2"), isCode("not_ready"));
    await assert.rejects(o.integrate("tsk_one", b.promotion(patch), verified), isCode("not_ready"));
    const target = { digest: read.submission!.digest, authoredBy: "reader-1" };
    assert.throws(() => {
      o.review("tsk_three", b.decision(target.digest, { target }));
    }, isCode("not_ready"));

    b.now += 1;
    decide("approve");
    decide("reject");
    assert.equal(o.ready().length, 0, "closing wins at the same instant");
    b.now += 1;
    decide("approve");
    const closing = o.integrate("tsk_one", b.promotion(patch), () => {
      decide("revoke");
      return verified();
    });
    await assert.rejects(closing, isCode("not_ready"));
    assert.equal(b.show("src/a.txt"), "a");
  });

  it("refuses to change a registered task's scope", async () => {
    await o.addTasks([b.task("one")]);
    await o.addTasks([b.task("one")]);
    await assert.rejects(
      o.addTasks([b.task("one", { fileScopes: ["src/", "docs/"] })]),
      isCode("invalid_task"),
    );
  });

  it("refuses other repositories, unknown bases, unknown profiles and read-only clones", async () => {
    const task = b.task("one");
    const { subject } = task;
    for (const [change, code] of [
      [{ subject: { ...subject, repository: "synthetic/other" } }, "invalid_task"],
      [{ subject: { ...subject, repositoryId: 2 } }, "invalid_task"],
      [{ project: "platform" }, "invalid_task"],
      [{ subject: { ...subject, revision: "b".repeat(40) } }, "invalid_task"],
      [{ profile: "nobody" }, "profile_mismatch"],
      [{ profile: "analyst" }, "profile_mismatch"],
      [{ fileScopes: ["src/.git/"] }, "invalid_task"],
    ] as const) {
      await assert.rejects(
        o.addTasks([b.task("one", change as Parameters<Bench["task"]>[1])]),
        isCode(code),
      );
    }
    o.close();
    o = await b.open({ writable: false });
    await assert.rejects(o.addTasks([task]), isCode("repository_not_writable"));
    await o.addTasks([b.reader("two")]);
  });
});

describe("leases", () => {
  it("grants one path to exactly one of two racing writers", async () => {
    await o.addTasks([
      b.task("one", { fileScopes: ["src/a.txt"] }),
      b.task("two", { fileScopes: ["src/"] }),
    ]);
    const results = await Promise.allSettled([
      o.acquire("tsk_one", "writer-1"),
      o.acquire("tsk_two", "writer-2"),
    ]);
    const lost = results.filter((r) => r.status === "rejected");
    assert.equal(lost.length, 1);
    assert.ok(isCode("scope_conflict")(lost[0]?.reason));
    assert.equal(o.liveLeases().length, 1);
  });

  it("grants one task to exactly one of two racing requests", async () => {
    await o.addTasks([b.task("one")]);
    const results = await Promise.allSettled([
      o.acquire("tsk_one", "writer-1"),
      o.acquire("tsk_one", "writer-2"),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  });

  it("lets writers with separate paths work at once, each in its own worktree", async () => {
    await o.addTasks([
      b.task("one", { fileScopes: ["src/a.txt"] }),
      b.task("two", { fileScopes: ["src/b.txt"] }),
    ]);
    const [one, two] = await Promise.all([
      o.acquire("tsk_one", "writer-1"),
      o.acquire("tsk_two", "writer-2"),
    ]);
    write(one.worktree, { "src/a.txt": "changed\n" });
    assert.equal(readFileSync(join(two.worktree, "src/a.txt"), "utf8"), "a\n");
    assert.deepEqual((await o.submit(one, PASS)).submission?.files, ["src/a.txt"]);
  });

  it("treats paths that differ only by case as the same path", () => {
    assert.equal(scopesOverlap(["src/A.txt"], ["SRC/a.txt"]), true);
    assert.equal(scopesOverlap(["src/"], ["src2/"]), false);
    for (const [x, y] of [
      ["src/\u03c2", "src/\u03a3"],
      ["src/\u00df", "src/SS"],
      ["src/\u017f", "src/s"],
      ["src/\u00e9", "src/e\u0301"],
    ] as const) {
      assert.equal(scopesOverlap([x], [y]), true, x);
    }
  });

  it("does not let one path be a file for one writer and a directory for another", async () => {
    for (const other of ["src/new/", "src/new/x.txt"]) {
      assert.equal(scopesOverlap(["src/new"], [other]), true);
      assert.equal(scopesOverlap([other], ["src/new"]), true);
    }
    assert.equal(scopesOverlap(["src/new"], ["src/newer"]), false);
  });

  it("does not touch a task it no longer owns when the worktree cannot be made", async () => {
    const limits = { timeoutMs: 100_000, maxAttempts: 3, maxTokens: 1, maxCostMicros: 0 };
    await o.addTasks([b.task("one", { limits }), b.task("two", { limits })]);
    for (const [id, end] of [
      ["tsk_one", () => o.cancel("tsk_one")],
      [
        "tsk_two",
        async () => {
          b.now += LEASE_MS;
          await o.expire();
        },
      ],
    ] as const) {
      const epoch = id === "tsk_one" ? 1 : 2;
      const taken = join(b.root, `state/worktrees/lease-${epoch}`);
      mkdirSync(taken);
      const acquiring = assert.rejects(o.acquire(id, "writer-1"), isCode("git_failed"));
      await until(() => o.liveLeases().length === 1);
      await end();
      await acquiring;
    }
    assert.deepEqual(
      o.status().map((t) => [t.state, t.failures]),
      [
        ["cancelled", 0],
        ["pending", 1],
      ],
    );
    assert.equal(o.exportRecords().filter((r) => r.schema === "Receipt").length, 2);
    await o.acquire("tsk_two", "writer-2");
  });

  it("hands out no worktree for a lease that ended while it was being made", async () => {
    await o.addTasks([b.task("one")]);
    const acquiring = assert.rejects(o.acquire("tsk_one", "writer-1"), isCode("lease_not_live"));
    await until(() => o.liveLeases().length === 1);
    await o.cancel("tsk_one");
    await acquiring;
    assert.equal(stateOf(o, "tsk_one"), "cancelled");
    assert.equal(existsSync(join(b.root, "state/worktrees/lease-1")), false);
    assert.deepEqual(o.quarantined(), []);
  });

  it("counts results that are not results as failed attempts", async () => {
    const bad = [undefined, null, "pass", {}, { outcome: "pass", reasonCode: null }];
    const circular: unknown[] = [];
    circular.push(circular);
    bad.push({ outcome: "pass", reasonCode: null, checks: circular } as never);
    const thrower = {
      id: "tests",
      required: true,
      get outcome(): never {
        throw new Error("SENTINEL");
      },
    };
    bad.push({ outcome: "pass", reasonCode: null, checks: [thrower] } as never);
    for (const [i, result] of bad.entries()) {
      await o.addTasks([b.reader(`bad${i}`)]);
      const lease = await o.acquire(`tsk_bad${i}`, "reader-1");
      const { receipt } = await o.submit(lease, result as never);
      assert.deepEqual([receipt.outcome, receipt.reasonCode], ["fail", "invalid_result"]);
      assert.equal(stateOf(o, `tsk_bad${i}`), "pending");
    }
  });

  it("matches principals to the task's role and profile", async () => {
    await o.addTasks([b.task("one")]);
    await assert.rejects(o.acquire("tsk_one", "reader-1"), isCode("role_mismatch"));
    await assert.rejects(o.acquire("tsk_one", "stranger"), isCode("unknown_principal"));
  });

  it("discards a stale writer after its lease expired and was granted again", async () => {
    await o.addTasks([b.task("one")]);
    const old = await o.acquire("tsk_one", "writer-1");
    write(old.worktree, { "src/a.txt": "late\n" });
    b.now += LEASE_MS;
    const fresh = await o.acquire("tsk_one", "writer-2");
    assert.ok(fresh.epoch > old.epoch);
    await assert.rejects(o.submit(old, PASS), isCode("lease_not_live"));
    assert.throws(() => o.renew(old), isCode("lease_not_live"));
    // A new epoch number copied into an old lease does not help either.
    await assert.rejects(o.submit({ ...old, epoch: fresh.epoch }, PASS), isCode("lease_not_live"));
    assert.deepEqual(o.quarantined()[0]?.files, ["src/a.txt"]);
    assert.equal(existsSync(old.worktree), false);
  });

  it("renews a lease, but not past the task's timeout", async () => {
    await o.addTasks([
      b.task("one", {
        limits: { timeoutMs: 15_000, maxAttempts: 2, maxTokens: 1, maxCostMicros: 0 },
      }),
    ]);
    const lease = await o.acquire("tsk_one", "writer-1");
    b.now += 9000;
    assert.equal(o.renew(lease).expiresAt, b.now + 6000);
    b.now += 6000;
    assert.throws(() => o.renew(lease), isCode("lease_not_live"));
  });

  it("retries up to maxAttempts and then fails, keeping every receipt", async () => {
    await o.addTasks([b.reader("one")]);
    const failed = { outcome: "fail", reasonCode: "tests_failed", checks: [] } as const;
    await o.submit(await o.acquire("tsk_one", "reader-1"), { ...failed, checks: [] });
    assert.equal(stateOf(o, "tsk_one"), "pending");
    await o.submit(await o.acquire("tsk_one", "reader-1"), { ...failed, checks: [] });
    assert.equal(stateOf(o, "tsk_one"), "failed");
    await assert.rejects(o.acquire("tsk_one", "reader-1"), isCode("not_ready"));
    const receipts = o.exportRecords().filter((r) => r.schema === "Receipt");
    assert.deepEqual(
      receipts.map((r) => [r.outcome, r.attempt, r.leaseEpoch]),
      [
        ["fail", 1, 1],
        ["fail", 2, 2],
      ],
    );
    receipts.forEach(validateRecord);
  });

  it("does not retry blocked work", async () => {
    await o.addTasks([b.reader("one")]);
    await o.submit(await o.acquire("tsk_one", "reader-1"), {
      outcome: "blocked",
      reasonCode: "isolation_unavailable",
      checks: [],
    });
    assert.equal(stateOf(o, "tsk_one"), "blocked");
  });

  it("turns a claimed pass with a missing required check into a failure", async () => {
    await o.addTasks([b.task("one")]);
    const lease = await o.acquire("tsk_one", "writer-1");
    write(lease.worktree, { "src/a.txt": "x\n" });
    const checks = [{ id: "tests", required: true, outcome: "skip" as const }];
    const { receipt, submission } = await o.submit(lease, { ...PASS, checks });
    assert.deepEqual([receipt.outcome, receipt.reasonCode], ["fail", "invalid_result"]);
    assert.equal(submission, null);
  });

  it("does not charge a task when the session gives its lease back", async () => {
    await o.addTasks([b.task("one")]);
    const lease = await o.acquire("tsk_one", "writer-1");
    write(lease.worktree, { "src/a.txt": "half\n" });
    assert.equal((await o.release(lease)).outcome, "cancelled");
    assert.deepEqual(
      o.status().map((t) => [t.state, t.failures]),
      [["pending", 0]],
    );
    assert.equal(o.quarantined().length, 1);
  });
});

describe("cancellation", () => {
  it("cancels mid-write, keeps the draft aside and refuses the late submission", async () => {
    await o.addTasks([b.task("one"), b.task("two", { dependsOn: ["tsk_one"] })]);
    const lease = await o.acquire("tsk_one", "writer-1");
    write(lease.worktree, { "src/a.txt": "half writ" });
    const before = b.head();
    await o.cancel("tsk_one");
    await assert.rejects(o.submit(lease, PASS), isCode("lease_not_live"));
    assert.equal(stateOf(o, "tsk_one"), "cancelled");
    assert.deepEqual(o.status()[1]?.waitingFor, ["dependency:tsk_one"]);
    assert.equal(o.quarantined()[0]?.reason, "task_cancelled");
    assert.equal(b.head(), before);
    assert.equal(o.liveLeases().length, 0);
  });

  it("wins against a submission that is already being collected", async () => {
    await o.addTasks([b.task("one")]);
    const lease = await o.acquire("tsk_one", "writer-1");
    write(lease.worktree, { "src/a.txt": "x\n" });
    const submitting = assert.rejects(o.submit(lease, PASS), isCode("lease_not_live"));
    await Promise.all([submitting, o.cancel("tsk_one")]);
    assert.equal(o.submission("tsk_one"), null);
    assert.equal(stateOf(o, "tsk_one"), "cancelled");
  });

  it("withdraws an approved patch", async () => {
    await o.addTasks([b.task("one")]);
    const digest = await propose(o, "tsk_one", { "src/a.txt": "x\n" });
    o.review("tsk_one", b.decision(digest));
    await o.cancel("tsk_one");
    await assert.rejects(
      o.integrate("tsk_one", b.promotion(digest), verified),
      isCode("stale_patch"),
    );
  });
});

describe("scope", () => {
  const attempts: [string, string, (worktree: string) => void][] = [
    [
      "a file outside the scope",
      "out_of_scope",
      (w) => {
        write(w, { "docs/c.txt": "x" });
      },
    ],
    [
      "a deletion outside the scope",
      "out_of_scope",
      (w) => {
        rmSync(join(w, "docs/c.txt"));
      },
    ],
    [
      "a case variant of the scope",
      "out_of_scope",
      (w) => {
        write(w, { "SRC/a.txt": "x" });
      },
    ],
    [
      "a move out of the scope",
      "out_of_scope",
      (w) => {
        renameSync(join(w, "src/a.txt"), join(w, "docs/a.txt"));
      },
    ],
    [
      "a symlink",
      "unsafe_change",
      (w) => {
        symlinkSync("/etc/hostname", join(w, "src/link"));
      },
    ],
    [
      "a worktree replaced by a link",
      "unsafe_change",
      (w) => {
        rmSync(w, { recursive: true });
        symlinkSync(b.repo, w);
      },
    ],
  ];
  for (const [name, code, change] of attempts) {
    it(`refuses ${name} and ends the task`, async () => {
      await o.addTasks([b.task("one")]);
      const lease = await o.acquire("tsk_one", "writer-1");
      change(lease.worktree);
      await assert.rejects(o.submit(lease, PASS), isCode(code));
      assert.equal(stateOf(o, "tsk_one"), "failed");
      assert.equal(o.submission("tsk_one"), null);
      const receipt = o.exportRecords().find((r) => r.schema === "Receipt");
      assert.equal(receipt?.reasonCode, code);
      assert.equal(receipt.outcome, "denied");
    });
  }

  it("does not let .gitignore hide a file from the scope check", async () => {
    b.land({ ".gitignore": "docs/hidden\n" });
    await o.adopt(b.adoption());
    await o.addTasks([b.task("one")]);
    const lease = await o.acquire("tsk_one", "writer-1");
    write(lease.worktree, { "src/a.txt": "x\n", "docs/hidden": "x\n" });
    await assert.rejects(o.submit(lease, PASS), isCode("out_of_scope"));
  });

  it("ignores what a worker does to the worktree's own Git state", async () => {
    await o.addTasks([b.task("one")]);
    const lease = await o.acquire("tsk_one", "writer-1");
    rmSync(join(lease.worktree, ".git"), { recursive: true });
    writeFileSync(join(lease.worktree, ".git"), "gitdir: /nowhere\n");
    write(lease.worktree, { "src/a.txt": "x\n" });
    assert.deepEqual((await o.submit(lease, PASS)).submission?.files, ["src/a.txt"]);
  });

  it("runs nothing a worker or the clone configured, and ignores replaced objects", async () => {
    const marker = join(b.root, "ran");
    const script = join(b.root, "x.sh");
    writeFileSync(script, `#!/bin/sh\necho ran >> ${marker}\ncat\n`, { mode: 0o755 });
    b.git("config", "filter.f.clean", script);
    b.git("config", "filter.f.smudge", script);
    b.git("config", "core.fsmonitor", script);
    b.git("config", "core.hooksPath", b.root);
    for (const hook of ["post-checkout", "reference-transaction", "post-index-change"]) {
      writeFileSync(join(b.root, hook), `#!/bin/sh\necho ran >> ${marker}\n`, { mode: 0o755 });
    }
    await o.addTasks([b.task("one")]);
    const lease = await o.acquire("tsk_one", "writer-1");
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", lease.worktree, ...args], {
        encoding: "utf8",
        env: { PATH: process.env["PATH"], GIT_CONFIG_GLOBAL: "/dev/null" },
      }).trim();
    assert.equal(git("status", "--porcelain"), "", "the worktree is an ordinary repository");
    // A tree with an extra change, put in place of the base tree.
    write(lease.worktree, { "docs/c.txt": "EVIL\n" });
    git("add", "docs/c.txt");
    git("replace", git("rev-parse", "HEAD^{tree}"), git("write-tree"));
    git("config", "core.fsmonitor", script);
    write(lease.worktree, { "docs/c.txt": "c\n", "src/a.txt": "x\n" });
    write(lease.worktree, { "src/.gitattributes": "* filter=f\n" });
    rmSync(marker, { force: true });
    const { submission } = await o.submit(lease, PASS);
    o.review("tsk_one", b.decision(submission!.digest));
    await o.integrate("tsk_one", b.promotion(submission!.digest), verified);
    assert.equal(existsSync(marker), false);
    b.git("config", "--unset", "core.fsmonitor");
    b.git("config", "--unset", "core.hooksPath");
    assert.equal(b.git("replace", "-l"), "");
    const changed = b.git("diff", "--name-only", "main~", "main").split("\n");
    assert.deepEqual(changed, ["src/.gitattributes", "src/a.txt"]);
  });

  it("refuses files that Git would skip", async () => {
    b.git("update-index", "--add", "--cacheinfo", `160000,${b.head()},docs/sub`);
    b.git("commit", "-q", "-m", "submodule");
    await o.adopt(b.adoption());
    const attempts = [
      { "docs/sub/x": "hidden" },
      { "docs/.git/x": "hidden" },
      { "docs/.git": "hidden" },
      { ".GIT/x": "hidden" },
    ];
    for (const [i, files] of attempts.entries()) {
      await o.addTasks([b.reader(`r${i}x`)]);
      const lease = await o.acquire(`tsk_r${i}x`, "reader-1");
      write(lease.worktree, files);
      await assert.rejects(o.submit(lease, PASS), isCode("unsafe_change"), Object.keys(files)[0]);
    }
    await o.addTasks([b.reader("pipe"), b.reader("clean")]);
    const lease = await o.acquire("tsk_pipe", "reader-1");
    execFileSync("mkfifo", [join(lease.worktree, "docs/pipe")]);
    await assert.rejects(o.submit(lease, PASS), isCode("unsafe_change"));
    // The empty submodule directory itself is not a change.
    await o.submit(await o.acquire("tsk_clean", "reader-1"), PASS);
  });

  it("reads files byte for byte, whatever .gitattributes says", async () => {
    b.land({ "docs/crlf.txt": "a\r\nb\r\n" });
    b.land({ ".gitattributes": "*.txt text\n" });
    await o.adopt(b.adoption());
    await o.addTasks([b.reader("one"), b.task("two")]);
    await o.submit(await o.acquire("tsk_one", "reader-1"), PASS);
    const lease = await o.acquire("tsk_two", "writer-1");
    write(lease.worktree, { "src/a.txt": "x\r\n" });
    const { submission } = await o.submit(lease, PASS);
    assert.deepEqual(submission?.files, ["src/a.txt"]);
    o.review("tsk_two", b.decision(submission.digest));
    await o.integrate("tsk_two", b.promotion(submission.digest), verified);
    assert.equal(b.git("cat-file", "-s", "main:src/a.txt"), "3");
  });

  it("works on a shallow clone", async () => {
    b.land({ "src/a.txt": "second\n" });
    const shallow = join(b.root, "shallow");
    b.git("clone", "-q", "--depth=1", `file://${b.repo}`, shallow);
    o.close();
    rmSync(join(b.root, "state"), { recursive: true });
    o = await b.open({ gitDir: join(shallow, ".git") });
    await o.addTasks([b.task("one")]);
    const digest = await propose(o, "tsk_one", { "src/a.txt": "new\n" });
    o.review("tsk_one", b.decision(digest));
    const commit = await o.integrate("tsk_one", b.promotion(digest), verified);
    assert.match(b.git(`--git-dir=${shallow}/.git`, "log", "--format=%H"), new RegExp(commit));
  });

  it("refuses any change from a reader, and an empty change from a writer", async () => {
    await o.addTasks([b.reader("one"), b.task("two")]);
    const reader = await o.acquire("tsk_one", "reader-1");
    write(reader.worktree, { "src/a.txt": "x" });
    await assert.rejects(o.submit(reader, PASS), isCode("out_of_scope"));
    await assert.rejects(
      o.submit(await o.acquire("tsk_two", "writer-1"), PASS),
      isCode("empty_change"),
    );
  });
});

describe("review and integration", () => {
  const approve = async (name = "one", files = { "src/a.txt": "new\n" }) => {
    const digest = await propose(o, `tsk_${name}`, files);
    b.now += 1;
    o.review(`tsk_${name}`, b.decision(digest));
    return digest;
  };

  it("integrates an approved, promoted and verified patch", async () => {
    await o.addTasks([b.task("one")]);
    const digest = await approve();
    const commit = await o.integrate("tsk_one", b.promotion(digest), (worktree, _, revision) => {
      assert.equal(readFileSync(join(worktree, "src/a.txt"), "utf8"), "new\n");
      assert.notEqual(revision, b.head(), "the branch has not moved yet");
      // Output of the checks must not reach the commit.
      write(worktree, { "src/generated.txt": "x" });
      return verified();
    });
    assert.equal(b.head(), commit);
    assert.equal(b.show("src/a.txt"), "new");
    assert.throws(() => b.show("src/generated.txt"));
    assert.equal(stateOf(o, "tsk_one"), "done");
    assert.match(b.git("log", "-1", "--format=%B"), new RegExp(`Patch: ${digest}`));
  });

  it("keeps binary content, deletions and executable bits", async () => {
    await o.addTasks([b.task("one")]);
    const bytes = Buffer.from([0, 255, 10, 13, 0]);
    const lease = await o.acquire("tsk_one", "writer-1");
    writeFileSync(join(lease.worktree, "src/bin"), bytes, { mode: 0o755 });
    rmSync(join(lease.worktree, "src/b.txt"));
    const { submission } = await o.submit(lease, PASS);
    o.review("tsk_one", b.decision(submission!.digest));
    await o.integrate("tsk_one", b.promotion(submission!.digest), verified);
    const tree = b.git("ls-tree", "-r", "refs/heads/main");
    assert.match(tree, /^100755 blob \w+\tsrc\/bin$/m);
    assert.doesNotMatch(tree, /src\/b\.txt/);
    assert.equal(b.git("cat-file", "-s", "refs/heads/main:src/bin"), String(bytes.length));
  });

  it("keeps the author, a past author and unregistered people from reviewing", async () => {
    await o.addTasks([b.task("one")]);
    const digest = await propose(o, "tsk_one", { "src/a.txt": "x\n" });
    for (const [decidedBy, code] of [
      [{ id: "writer-1", role: "verifier" }, "unknown_principal"],
      [{ id: "stranger", role: "verifier" }, "unknown_principal"],
    ] as const) {
      assert.throws(() => {
        o.review(
          "tsk_one",
          b.decision(digest, { decidedBy, target: { digest, authoredBy: "writer-2" } }),
        );
      }, isCode(code));
    }
    assert.throws(() => {
      o.review("tsk_one", b.decision(digest, { target: { digest, authoredBy: "writer-2" } }));
    }, isCode("wrong_target"));
    assert.equal(stateOf(o, "tsk_one"), "in_review");
  });

  it("keeps a verifier from reviewing a task it worked on earlier", async () => {
    await o.addTasks([
      b.task("one", { role: "verifier", profile: "checker", fileScopes: [], requiresReview: true }),
    ]);
    await o.release(await o.acquire("tsk_one", "verifier-1"));
    const { submission } = await o.submit(await o.acquire("tsk_one", "verifier-2"), PASS);
    const target = { digest: submission!.digest, authoredBy: "verifier-2" };
    assert.throws(() => {
      o.review("tsk_one", b.decision(target.digest, { target }));
    }, isCode("reviewer_conflict"));
    const decidedBy = { id: "owner-1", role: "owner" } as const;
    o.review("tsk_one", b.decision(target.digest, { target, decidedBy }));
    assert.equal(stateOf(o, "tsk_one"), "done");
  });

  it("does not apply an approval to a different diff", async () => {
    await o.addTasks([b.task("one")]);
    const first = await approve();
    const oldApproval = b.decision(first);
    o.revoke("tsk_one", b.decision(first, { kind: "revocation", verdict: "revoke" }));
    b.now += 1;
    const second = await propose(o, "tsk_one", { "src/a.txt": "other\n" });
    assert.notEqual(second, first);
    assert.throws(() => {
      o.review("tsk_one", oldApproval);
    }, isCode("wrong_target"));
    await assert.rejects(
      o.integrate("tsk_one", b.promotion(first), verified),
      isCode("not_approved"),
    );
    assert.equal(b.show("src/a.txt"), "a");
  });

  it("does not carry an approval over when identical work is submitted again", async () => {
    await o.addTasks([b.task("one")]);
    const digest = await propose(o, "tsk_one", { "src/a.txt": "new\n" });
    const used = b.decision(digest);
    const unused = b.decision(digest);
    o.review("tsk_one", used);
    o.revoke("tsk_one", b.decision(digest, { kind: "revocation", verdict: "revoke" }));
    assert.equal(await propose(o, "tsk_one", { "src/a.txt": "new\n" }), digest);
    assert.throws(() => {
      o.review("tsk_one", used);
    }, isCode("wrong_target"));
    await o.cancel("tsk_one");
    await o.addTasks([b.task("two")]);
    b.now += 1;
    await propose(o, "tsk_two", { "src/a.txt": "new\n" });
    assert.throws(() => {
      o.review("tsk_two", unused);
    }, isCode("wrong_target"));
  });

  it("needs an owner's promotion of the same digest", async () => {
    await o.addTasks([b.task("one")]);
    const digest = await approve();
    await assert.rejects(
      o.integrate("tsk_one", b.decision(digest, { kind: "promotion" }), verified),
      isCode("not_approved"),
    );
    await assert.rejects(
      o.integrate("tsk_one", b.decision(digest), verified),
      isCode("wrong_target"),
    );
    assert.equal(stateOf(o, "tsk_one"), "approved");
  });

  it("needs someone else to promote what an owner reviewed", async () => {
    await o.addTasks([b.task("one")]);
    const digest = await propose(o, "tsk_one", { "src/a.txt": "x\n" });
    o.review("tsk_one", b.decision(digest, { decidedBy: { id: "owner-1", role: "owner" } }));
    await assert.rejects(
      o.integrate("tsk_one", b.promotion(digest), verified),
      isCode("reviewer_conflict"),
    );
  });

  it("refuses decisions about another project, and revocations by a writer", async () => {
    await o.addTasks([b.task("one")]);
    const digest = await propose(o, "tsk_one", { "src/a.txt": "x\n" });
    assert.throws(() => {
      o.review("tsk_one", b.decision(digest, { project: "platform" }));
    }, isCode("wrong_target"));
    o.review("tsk_one", b.decision(digest));
    const revoke = { kind: "revocation", verdict: "revoke" } as const;
    assert.throws(() => {
      const decidedBy = { id: "writer-2", role: "writer" } as const;
      o.revoke("tsk_one", b.decision(digest, { ...revoke, decidedBy }));
    }, isCode("role_mismatch"));
    assert.equal(stateOf(o, "tsk_one"), "approved");
  });

  it("gives the same edit on another base another digest", async () => {
    await o.addTasks([b.task("one"), b.task("two", { fileScopes: ["docs/"] })]);
    const first = await propose(o, "tsk_one", { "src/a.txt": "new\n" });
    o.review("tsk_one", b.decision(first, { verdict: "reject" }));
    const other = await propose(o, "tsk_two", { "docs/c.txt": "new\n" });
    o.review("tsk_two", b.decision(other));
    await o.integrate("tsk_two", b.promotion(other), verified);
    assert.notEqual(await propose(o, "tsk_one", { "src/a.txt": "new\n" }), first);
  });

  it("does not integrate on an expired approval", async () => {
    await o.addTasks([b.task("one")]);
    const digest = await propose(o, "tsk_one", { "src/a.txt": "x\n" });
    const expiresAt = new Date(b.now + 1000).toISOString();
    o.review("tsk_one", b.decision(digest, { expiresAt }));
    b.now += 1000;
    await assert.rejects(
      o.integrate("tsk_one", b.promotion(digest), verified),
      isCode("not_approved"),
    );
  });

  it("sends rejected work back and does not integrate failed verification", async () => {
    await o.addTasks([b.task("one")]);
    const first = await propose(o, "tsk_one", { "src/a.txt": "x\n" });
    o.review("tsk_one", b.decision(first, { verdict: "reject", reasons: ["tests_missing"] }));
    assert.equal(stateOf(o, "tsk_one"), "pending");
    b.now += 1;
    const second = await approve();
    const before = b.head();
    const skipped = { id: "tests", required: true, outcome: "skip" as const };
    await assert.rejects(
      o.integrate("tsk_one", b.promotion(second), () =>
        Promise.resolve({ outcome: "pass", checks: [skipped] }),
      ),
      isCode("verification_failed"),
    );
    assert.equal(b.head(), before);
    assert.equal(stateOf(o, "tsk_one"), "failed", "both attempts are used");
  });

  it("drops an approval when other work lands in its scope", async () => {
    await o.addTasks([b.task("one"), b.task("two", { fileScopes: ["docs/"] })]);
    const one = await approve();
    const two = await propose(o, "tsk_two", { "docs/c.txt": "x\n" });
    b.land({ "src/b.txt": "outside\n" });
    await o.adopt(b.adoption());
    await assert.rejects(o.integrate("tsk_one", b.promotion(one), verified), isCode("stale_patch"));
    assert.equal(stateOf(o, "tsk_one"), "pending");
    assert.equal(o.status()[0]?.failures, 0);
    assert.equal(o.submission("tsk_two")?.digest, two, "a separate scope is unaffected");
  });

  it("refuses a draft whose scope changed while the writer was working", async () => {
    await o.addTasks([b.task("one")]);
    const lease = await o.acquire("tsk_one", "writer-1");
    write(lease.worktree, { "src/a.txt": "mine\n" });
    b.land({ "src/a.txt": "theirs\n" });
    const { receipt, submission } = await o.submit(lease, PASS);
    assert.equal(submission, null);
    assert.equal(receipt.reasonCode, "stale_base");
    assert.equal(stateOf(o, "tsk_one"), "pending");
    await assert.rejects(o.acquire("tsk_one", "writer-1"), isCode("branch_moved"));
    await o.adopt(b.adoption());
    const again = await o.acquire("tsk_one", "writer-1");
    assert.equal(readFileSync(join(again.worktree, "src/a.txt"), "utf8"), "theirs\n");
  });

  it("combines separate patches one at a time and verifies the combined tree", async () => {
    await o.addTasks([
      b.task("one", { fileScopes: ["src/a.txt"] }),
      b.task("two", { fileScopes: ["src/b.txt"] }),
    ]);
    const one = await approve("one", { "src/a.txt": "A\n" });
    const two = await approve("two", { "src/b.txt": "B\n" } as never);
    const seen: string[] = [];
    const look = (worktree: string) => {
      seen.push(["a", "b"].map((f) => readFileSync(join(worktree, `src/${f}.txt`), "utf8")).join());
      return verified();
    };
    await Promise.all([
      o.integrate("tsk_one", b.promotion(one), look),
      o.integrate("tsk_two", b.promotion(two), look),
    ]);
    assert.deepEqual(seen, ["A\n,b\n", "A\n,B\n"]);
    assert.equal(b.show("src/a.txt") + b.show("src/b.txt"), "AB");
  });

  it("does not move a branch that someone else moved during verification", async () => {
    await o.addTasks([b.task("one")]);
    const digest = await approve();
    let theirs = "";
    await assert.rejects(
      o.integrate("tsk_one", b.promotion(digest), () => {
        theirs = b.land({ "src/a.txt": "theirs\n" });
        return verified();
      }),
      isCode("branch_moved"),
    );
    assert.equal(b.head(), theirs);
    await o.adopt(b.adoption());
    assert.equal(stateOf(o, "tsk_one"), "pending");
  });

  it("leaves a promotion usable when the branch moved elsewhere", async () => {
    await o.addTasks([b.task("one")]);
    const promotion = b.promotion(await approve());
    await assert.rejects(
      o.integrate("tsk_one", promotion, () => {
        b.land({ "docs/c.txt": "outside\n" });
        return verified();
      }),
      isCode("branch_moved"),
    );
    await o.adopt(b.adoption());
    // Nobody touched this scope, so the review still stands. Verification runs again.
    await o.integrate("tsk_one", promotion, verified);
    assert.equal(b.show("src/a.txt") + b.show("docs/c.txt"), "newoutside");
  });

  it("accepts only its own commit when a stranger built on it before it was settled", async () => {
    await o.addTasks([b.task("one"), b.reader("two")]);
    const digest = await approve();
    const before = b.head();
    await b.withGit(
      'git "$@"; r=$?; [[ "$*" == *update-ref* ]] && sleep 0.3; exit $r',
      async () => {
        const integrating = o.integrate("tsk_one", b.promotion(digest), verified);
        await until(() => b.head() !== before);
        b.git("commit", "-q", "--allow-empty", "-m", "planted");
        await integrating;
      },
    );
    assert.equal(stateOf(o, "tsk_one"), "done");
    await assert.rejects(o.acquire("tsk_two", "reader-1"), isCode("branch_moved"));
  });

  it("uses an adoption once, so an old one cannot bring back an old revision", async () => {
    await o.addTasks([b.task("one")]);
    const adopted = b.land({ "docs/c.txt": "theirs\n" });
    const adoption = b.adoption();
    await o.adopt(adoption);
    const digest = await approve();
    await o.integrate("tsk_one", b.promotion(digest), verified);
    b.git("update-ref", "refs/heads/main", adopted);
    await assert.rejects(o.adopt(adoption), isCode("wrong_target"));
    // Never used, but the owner promoted the patch after it.
    const early = { createdAt: new Date(b.now - 1000).toISOString() };
    await assert.rejects(o.adopt(b.adoption(early)), isCode("wrong_target"));
    b.now += 1000;
    await o.adopt(b.adoption());
    b.now += 1000;
    const other = b.land({ "docs/c.txt": "again\n" });
    const unused = b.adoption();
    b.now += 1000;
    b.land({ "docs/c.txt": "last\n" });
    await o.adopt(b.adoption());
    b.git("update-ref", "refs/heads/main", other);
    await assert.rejects(o.adopt(unused), isCode("wrong_target"));
    assert.equal(stateOf(o, "tsk_one"), "done");
  });

  it("remembers a later adoption when it integrates an earlier promotion", async () => {
    await o.addTasks([b.task("one")]);
    const promotion = b.promotion(await approve());
    b.now += 1000;
    const older = b.land({ "docs/c.txt": "older\n" });
    const unused = b.adoption();
    b.now += 1000;
    b.land({ "docs/c.txt": "newer\n" });
    await o.adopt(b.adoption());
    await o.integrate("tsk_one", promotion, verified);
    b.git("update-ref", "refs/heads/main", older);
    await assert.rejects(o.adopt(unused), isCode("wrong_target"));
    b.now += 1000;
    await o.adopt(b.adoption());
  });

  it("does not report a withdrawal once the branch may have moved", async () => {
    await o.addTasks([b.task("one", { gates: ["g"] }), b.task("two", { fileScopes: ["docs/"] })]);
    const owner = { id: "owner-1", role: "owner" } as const;
    const gate = (name: string, verdict: "approve" | "reject") => {
      const target = gateDigest("synthetic", name);
      o.decideGate(name, b.decision(target, { kind: "policy", verdict, decidedBy: owner }));
    };
    gate("g", "approve");
    const digest = await approve();
    const before = b.head();
    await b.withGit(
      'git "$@"; r=$?; [[ "$*" == *update-ref* ]] && sleep 0.3; exit $r',
      async () => {
        const integrating = o.integrate("tsk_one", b.promotion(digest), verified);
        await until(() => b.head() !== before);
        await assert.rejects(o.cancel("tsk_one"), isCode("integrating"));
        assert.throws(() => {
          o.revoke("tsk_one", b.decision(digest, { kind: "revocation", verdict: "revoke" }));
        }, isCode("integrating"));
        assert.throws(() => {
          gate("g", "reject");
        }, isCode("integrating"));
        gate("other", "reject");
        await assert.rejects(o.acquire("tsk_one", "writer-2"), isCode("not_ready"));
        // Its own commit is on the branch but not settled. That must not look like a stranger's.
        await o.acquire("tsk_two", "writer-2");
        await integrating;
      },
    );
    assert.equal(stateOf(o, "tsk_one"), "done");
    assert.deepEqual(
      o.liveLeases().map((lease) => lease.taskId),
      ["tsk_two"],
    );
  });

  it("reports a branch that could not be moved, and lets the promotion be used again", async () => {
    await o.addTasks([b.task("one")]);
    const promotion = b.promotion(await approve());
    await b.withGit('[[ "$*" == *update-ref* ]] && exit 1; git "$@"', () =>
      assert.rejects(o.integrate("tsk_one", promotion, verified), isCode("git_failed")),
    );
    await o.integrate("tsk_one", promotion, verified);
  });

  it("does not build on a commit nobody reviewed until an owner adopts it", async () => {
    await o.addTasks([b.task("one"), b.task("two", { fileScopes: ["docs/"] })]);
    const digest = await approve();
    const lease = await o.acquire("tsk_two", "writer-2");
    write(lease.worktree, { "docs/c.txt": "mine\n" });
    b.land({ "src/planted.txt": "x\n" });
    await reopen();
    const promotion = b.promotion(digest);
    await assert.rejects(o.integrate("tsk_one", promotion, verified), isCode("branch_moved"));
    // Work that was already leased can still be handed in.
    assert.ok((await o.submit(lease, PASS)).submission);
    await assert.rejects(o.addTasks([b.task("six")]), isCode("invalid_task"));

    const { target } = b.adoption();
    b.land({ "src/more.txt": "x\n" });
    for (const [decision, code] of [
      [b.adoption({ target }), "wrong_target"],
      [b.adoption({ decidedBy: { id: "verifier-1", role: "verifier" } }), "not_approved"],
      [b.adoption({ verdict: "reject" }), "not_approved"],
      [b.adoption({ project: "platform" }), "wrong_target"],
    ] as const) {
      await assert.rejects(o.adopt(decision), isCode(code));
    }
    await o.adopt(b.adoption());
    assert.equal(stateOf(o, "tsk_one"), "pending", "its scope changed");
    assert.equal(stateOf(o, "tsk_two"), "in_review");
    await o.addTasks([b.task("six")]);
  });

  /** Script lines that say a command was reached and then wait for the test. */
  const hold = (name: string) =>
    `{ touch ${b.root}/${name}; until [[ -e ${b.root}/${name}-over ]]; do sleep 0.02; done; }`;
  const reached = (name: string) => until(() => existsSync(join(b.root, name)));
  const letGo = (name: string) => {
    writeFileSync(join(b.root, `${name}-over`), "");
  };

  it("sees work that lands while a submission is being compared", async () => {
    await o.addTasks([b.task("one"), b.task("two")]);
    const one = await approve();
    const lease = await o.acquire("tsk_two", "writer-2");
    write(lease.worktree, { "src/b.txt": "mine\n" });
    const script = `git "$@"; r=$?; [[ "$*" == *diff-tree* && ! -e ${b.root}/diff ]] && ${hold("diff")}; exit $r`;
    await b.withGit(script, async () => {
      const submitting = o.submit(lease, PASS);
      await reached("diff");
      await o.integrate("tsk_one", b.promotion(one), verified);
      letGo("diff");
      assert.equal((await submitting).receipt.reasonCode, "stale_base");
    });
  });

  it("does not take its own new commit for a stranger's, however the steps overlap", async () => {
    await o.addTasks([b.task("one"), b.reader("two")]);
    const one = await approve();
    const script = `git "$@"; r=$?
      [[ "$*" == *update-ref* ]] && ${hold("moved")}
      [[ "$*" == *rev-parse* && -e ${b.root}/moved && ! -e ${b.root}/read ]] && ${hold("read")}
      exit $r`;
    await b.withGit(script, async () => {
      const integrating = o.integrate("tsk_one", b.promotion(one), verified);
      await reached("moved");
      // Reads the new commit before it is settled, and compares it only afterwards.
      const acquiring = o.acquire("tsk_two", "reader-1");
      await reached("read");
      letGo("moved");
      await integrating;
      letGo("read");
      await acquiring;
    });
  });

  it("does not take a running integration for one that was cut short", async () => {
    await o.addTasks([b.task("one")]);
    const one = await approve();
    const script = `[[ "$*" == *update-ref* ]] && ${hold("moving")}; git "$@"`;
    await b.withGit(script, async () => {
      const integrating = o.integrate("tsk_one", b.promotion(one), verified);
      await reached("moving");
      const order: string[] = [];
      const recovering = o.recover().then(() => order.push("recovered"));
      // Time in which a recovery that does not wait would drop the record.
      await Promise.race([recovering, new Promise((resolve) => setTimeout(resolve, 300))]);
      letGo("moving");
      await integrating.then(() => order.push("integrated"));
      await recovering;
      assert.deepEqual(order, ["integrated", "recovered"]);
    });
    assert.equal(stateOf(o, "tsk_one"), "done");
  });

  it("keeps the task's title out of the commit", async () => {
    const title = "Secret plan\n\nReviewed-by: owner-1";
    await o.addTasks([b.task("one", { title, classification: "restricted" })]);
    await o.integrate("tsk_one", b.promotion(await approve()), verified);
    assert.doesNotMatch(b.git("log", "-1", "--format=%B"), /Secret|Reviewed-by/);
  });

  it("believes the branch, not the exit code, about whether a patch landed", async () => {
    await o.addTasks([b.task("one")]);
    const digest = await approve();
    await b.withGit('git "$@"; r=$?; [[ "$*" == *update-ref* ]] && exit 1; exit $r', () =>
      o.integrate("tsk_one", b.promotion(digest), verified),
    );
    assert.equal(stateOf(o, "tsk_one"), "done");
    assert.equal(b.show("src/a.txt"), "new");
  });

  it("drops an approval if its scope changed while its integration failed", async () => {
    await o.addTasks([b.task("one")]);
    const digest = await approve();
    // The branch moves after the intent is stored, just before the update.
    const land = `cd ${b.repo} && echo theirs > src/b.txt && git -c user.name=t -c user.email=t@l commit -qam x`;
    const script = `[[ "$*" == *update-ref* ]] && { (${land}); touch ${b.root}/landed; sleep 0.3; }; git "$@"`;
    await b.withGit(script, async () => {
      const integrating = o.integrate("tsk_one", b.promotion(digest), verified);
      const failed = assert.rejects(integrating, isCode("branch_moved"));
      await until(() => existsSync(join(b.root, "landed")));
      await Promise.all([failed, o.adopt(b.adoption())]);
    });
    assert.equal(stateOf(o, "tsk_one"), "pending");
  });

  it("sends a patch back to review when its approval runs out", async () => {
    await o.addTasks([b.task("one")]);
    const digest = await propose(o, "tsk_one", { "src/a.txt": "x\n" });
    const expiresAt = new Date(b.now + 1000).toISOString();
    o.review("tsk_one", b.decision(digest, { expiresAt }));
    b.now += 1000;
    await o.expire();
    assert.equal(stateOf(o, "tsk_one"), "in_review");
    o.review("tsk_one", b.decision(digest));
    await o.integrate("tsk_one", b.promotion(digest), verified);
  });

  it("does not reopen a finished task", async () => {
    await o.addTasks([b.reader("one", { requiresReview: true })]);
    const { submission } = await o.submit(await o.acquire("tsk_one", "reader-1"), PASS);
    assert.equal(o.readDraft("tsk_one").length, 0);
    const target = { digest: submission!.digest, authoredBy: "reader-1" };
    o.review("tsk_one", b.decision(target.digest, { target }));
    const revocation = { target, kind: "revocation", verdict: "revoke" } as const;
    assert.throws(() => {
      o.revoke("tsk_one", b.decision(target.digest, revocation));
    }, isCode("not_approved"));
    await o.cancel("tsk_one");
    assert.equal(stateOf(o, "tsk_one"), "done");
  });

  it("refuses an unused decision on identical work from the same instant", async () => {
    await o.addTasks([b.task("one")]);
    const digest = await approve();
    b.now += 5;
    const unused = b.decision(digest);
    o.revoke("tsk_one", b.decision(digest, { kind: "revocation", verdict: "revoke" }));
    await propose(o, "tsk_one", { "src/a.txt": "new\n" });
    assert.throws(() => {
      o.review("tsk_one", unused);
    }, isCode("wrong_target"));
  });

  it("keeps a receipt of each verification and needs a required check", async () => {
    for (const [name, result, reason] of [
      ["none", { outcome: "pass", checks: [] }, "verification_failed"],
      ["bad", undefined, "verification_failed"],
      ["odd", { outcome: "pass", checks: [{ required: true }] }, "invalid_result"],
      ["good", await verified(), null],
    ] as const) {
      await o.addTasks([b.task(name)]);
      const digest = await approve(name, { "src/a.txt": `${name}\n` });
      const done = o.integrate(`tsk_${name}`, b.promotion(digest), () =>
        Promise.resolve(result as never),
      );
      if (reason === null) await done;
      else await assert.rejects(done, isCode("verification_failed"));
      const receipt = o
        .exportRecords()
        .findLast((r) => r.schema === "Receipt" && r.action === "verify_integration");
      assert.ok(receipt?.schema === "Receipt");
      assert.deepEqual([receipt.reasonCode, receipt.patchDigest], [reason, digest]);
      if (reason !== null) await o.cancel(`tsk_${name}`);
    }
  });

  it("records a verifier that throws or never ends, and lets it run again", async () => {
    const timers: (() => void)[] = [];
    o.close();
    o = await b.open({
      verifyMs: 5000,
      after: (ms, callback) => {
        assert.equal(ms, 5000);
        timers.push(callback);
        return () => undefined;
      },
    });
    await o.addTasks([b.task("one")]);
    const promotion = b.promotion(await approve());
    const seen: AbortSignal[] = [];
    const paths = new Set<string>();
    const verifiers: Record<string, Verifier> = {
      verifier_crashed: () => {
        throw new Error("SENTINEL");
      },
      verifier_timed_out: (path, _task, _revision, signal) => {
        paths.add(path);
        seen.push(signal);
        timers.at(-1)?.();
        return new Promise(() => undefined);
      },
    };
    for (const [reason, verify] of Object.entries(verifiers)) {
      b.now += 1;
      await assert.rejects(o.integrate("tsk_one", promotion, verify), (error: Error) => {
        assert.doesNotMatch(inspect(error), /SENTINEL/);
        return isCode("verification_failed")(error);
      });
      const receipt = o.exportRecords().at(-1);
      assert.ok(receipt?.schema === "Receipt" && receipt.action === "verify_integration");
      assert.deepEqual([receipt.outcome, receipt.reasonCode], ["incomplete", reason]);
      assert.equal(stateOf(o, "tsk_one"), "approved");
      assert.equal(o.status()[0]?.failures, 0);
    }
    assert.equal(seen[0]?.aborted, true);
    await o.recover();
    await o.integrate("tsk_one", promotion, (path) => {
      assert.ok(paths.size === 1 && !paths.has(path), "the late verifier may still write there");
      return verified();
    });
  });

  it("takes a string from a verifier for a malformed result", async () => {
    await o.addTasks([b.task("one")]);
    const promotion = b.promotion(await approve());
    const verify = (() => Promise.resolve("all_good")) as unknown as Verifier;
    await assert.rejects(o.integrate("tsk_one", promotion, verify), isCode("verification_failed"));
    const receipt = o.exportRecords().at(-1);
    assert.ok(receipt?.schema === "Receipt" && receipt.outcome === "fail");
  });

  it("refuses a time limit that a timer cannot keep", async () => {
    o.close();
    for (const verifyMs of [0, -1, 1.5, NaN, Infinity, 2 ** 31]) {
      await assert.rejects(b.open({ verifyMs }), RangeError);
    }
    o = await b.open({ verifyMs: 2 ** 31 - 1 });
  });

  it("does not take a failure of Git for a patch that no longer fits", async () => {
    await o.addTasks([b.task("one")]);
    const promotion = b.promotion(await approve());
    for (const step of ["apply --index", "apply --check", "write-tree", "commit-tree"]) {
      const code = step === "apply --check" ? 128 : 1;
      await b.withGit(`[[ "$*" == *"${step}"* ]] && exit ${code}; git "$@"`, () =>
        assert.rejects(o.integrate("tsk_one", promotion, verified), isCode("git_failed"), step),
      );
      assert.equal(stateOf(o, "tsk_one"), "approved", step);
    }
    // Adopted without a check of its scope, which only a fault could cause.
    await b.withGit('[[ "$*" == *"apply --check"* ]] && exit 1; git "$@"', () =>
      assert.rejects(o.integrate("tsk_one", promotion, verified), isCode("stale_patch")),
    );
    assert.equal(stateOf(o, "tsk_one"), "pending");
  });

  it("ends the lease and keeps the draft when Git fails late in a submission", async () => {
    await o.addTasks([b.task("one")]);
    for (const step of ["diff-tree", "rev-parse"]) {
      const lease = await o.acquire("tsk_one", "writer-1");
      write(lease.worktree, { "src/a.txt": "new\n" });
      await b.withGit(`[[ "$*" == *${step}* ]] && exit 1; git "$@"`, () =>
        assert.rejects(o.submit(lease, PASS), isCode("git_failed"), step),
      );
      const receipt = o.exportRecords().at(-1);
      assert.ok(receipt?.schema === "Receipt" && receipt.reasonCode === "git_failed");
      assert.deepEqual(o.quarantined().at(-1)?.files, ["src/a.txt"]);
      assert.notEqual(stateOf(o, "tsk_one"), "leased");
    }
  });

  it("does not use a decision on one task for another with the same patch", async () => {
    await o.addTasks([b.task("one"), b.task("two")]);
    const files = { "src/a.txt": "same\n" };
    const digest = await propose(o, "tsk_one", files);
    const receipts = new Map<string, { id: string; digest: Sha256 }>();
    const remember = (name: string) => {
      const receipt = o.exportRecords().findLast((r) => r.schema === "Receipt");
      if (receipt !== undefined) receipts.set(name, { id: receipt.id, digest: receipt.digest });
    };
    remember("one");
    assert.equal(await propose(o, "tsk_two", files), digest);
    remember("two");
    const linked = (name: string) => ({ evidence: [receipts.get(name)!] });
    for (const evidence of [{}, linked("one")]) {
      assert.throws(() => {
        o.review("tsk_two", b.decision(digest, evidence));
      }, isCode("wrong_target"));
    }
    o.review("tsk_two", b.decision(digest, linked("two")));
    await assert.rejects(
      o.integrate("tsk_two", b.promotion(digest), verified),
      isCode("wrong_target"),
    );
    await o.integrate("tsk_two", b.promotion(digest, linked("two")), verified);
  });

  it("needs no link to take back work, or from a decision older than the other patch", async () => {
    await o.addTasks([b.task("one"), b.task("two")]);
    const files = { "src/a.txt": "same\n" };
    const digest = await propose(o, "tsk_one", files);
    o.review("tsk_one", b.decision(digest));
    const promotion = b.promotion(digest);
    b.now += 1;
    await propose(o, "tsk_two", files);
    const refused = () => Promise.reject(new Error("stop"));
    await assert.rejects(
      o.integrate("tsk_one", promotion, refused),
      isCode("verification_failed"),
      "the promotion was accepted",
    );
    o.revoke("tsk_one", b.decision(digest, { kind: "revocation", verdict: "revoke" }));
    assert.notEqual(stateOf(o, "tsk_one"), "approved");
  });

  it("checks after verification that the approval is still in force", async () => {
    await o.addTasks([b.task("one")]);
    const digest = await propose(o, "tsk_one", { "src/a.txt": "x\n" });
    const expiresAt = new Date(b.now + 1000).toISOString();
    o.review("tsk_one", b.decision(digest, { expiresAt }));
    const before = b.head();
    const slow = () => {
      b.now += 1000;
      return verified();
    };
    await assert.rejects(o.integrate("tsk_one", b.promotion(digest), slow), isCode("not_approved"));
    assert.equal(b.head(), before);
  });

  it("drops an approval when its own integration lands in the same scope", async () => {
    await o.addTasks([b.task("one"), b.task("two")]);
    const one = await approve("one", { "src/a.txt": "A\n" });
    const two = await approve("two", { "src/b.txt": "B\n" } as never);
    await o.integrate("tsk_one", b.promotion(one), verified);
    assert.equal(stateOf(o, "tsk_two"), "pending");
    await assert.rejects(o.integrate("tsk_two", b.promotion(two), verified), isCode("stale_patch"));
  });

  it("refuses a decision dated in the future", async () => {
    await o.addTasks([b.task("one")]);
    const digest = await propose(o, "tsk_one", { "src/a.txt": "x\n" });
    const createdAt = new Date(b.now + 1).toISOString();
    assert.throws(() => {
      o.review("tsk_one", b.decision(digest, { createdAt }));
    }, isCode("not_approved"));
  });

  it("does not integrate a task cancelled during verification", async () => {
    await o.addTasks([b.task("one")]);
    const digest = await approve();
    const before = b.head();
    await assert.rejects(
      o.integrate("tsk_one", b.promotion(digest), async () => {
        await o.cancel("tsk_one");
        return verified();
      }),
      isCode("stale_patch"),
    );
    assert.equal(b.head(), before);
    assert.equal(stateOf(o, "tsk_one"), "cancelled");
  });
});

describe("policy", () => {
  /** Runs one task from lease to integration and returns what policy was asked. */
  const throughout = async (refuse: (query: ActionQuery) => boolean = () => false) => {
    const asked: ActionQuery[] = [];
    o.close();
    o = await b.open({
      authorize: (query) => {
        asked.push(query);
        return { allow: !refuse(query), reason: "protected_path" };
      },
    });
    await o.addTasks([b.task("one")]);
    const digest = await propose(o, "tsk_one", { "src/a.txt": "x\n" });
    o.review("tsk_one", b.decision(digest));
    await o.integrate("tsk_one", b.promotion(digest), verified);
    return asked;
  };

  it("denies everything when there is none", async () => {
    o.close();
    // As an untyped caller would, by leaving the option out.
    o = await b.open({ authorize: undefined as never });
    await o.addTasks([b.reader("one")]);
    await assert.rejects(o.acquire("tsk_one", "reader-1"), /policy_denied: no_policy_configured/);
    await assert.rejects(o.adopt(b.adoption()), isCode("policy_denied"));
    assert.throws(decide, isCode("policy_denied"));
    assert.equal(o.liveLeases().length, 0);
    assert.equal(stateOf(o, "tsk_one"), "pending");
  });
  const decide = () => {
    const decidedBy = { id: "owner-1", role: "owner" } as const;
    o.decideGate("g", b.decision(gateDigest("synthetic", "g"), { kind: "policy", decidedBy }));
  };

  it("is asked about every step and path, with the facts it needs", async () => {
    const asked = await throughout();
    assert.deepEqual(
      [...new Set(asked.map((q) => `${q.principal.id} ${q.action} ${q.resource}`))],
      [
        "writer-1 task.lease task:tsk_one",
        "writer-1 repo.write path:src/",
        "writer-1 repo.write path:src/a.txt",
        "verifier-1 repo.review task:tsk_one",
        "verifier-1 repo.review path:src/a.txt",
        "owner-1 repo.promote task:tsk_one",
        "owner-1 repo.promote path:src/a.txt",
      ],
    );
    const write = asked.find((q) => q.resource === "path:src/a.txt");
    assert.deepEqual(write, {
      action: "repo.write",
      resource: "path:src/a.txt",
      principal: { id: "writer-1", role: "writer" },
      project: "synthetic",
      classification: "public",
      policyVersion: "policy-0",
      task: { id: "tsk_one", purpose: "synthetic_fixture" },
      leaseEpoch: 1,
      target: asked.find((q) => q.action === "repo.review")?.target,
    });
    assert.match(String(write.target), /^sha256:/);
  });

  it("stops running work during a halt, and lets it run again afterwards", async () => {
    let halted = false;
    const epochs: unknown[] = [];
    o.close();
    o = await b.open({
      authorize: ({ action, leaseEpoch }) => {
        if (action === "task.lease") epochs.push(leaseEpoch);
        return { allow: !halted, reason: "halted" };
      },
    });
    const { limits } = b.task("one");
    await o.addTasks([b.task("one", { limits: { ...limits, maxAttempts: 1 } })]);
    const lease = await o.acquire("tsk_one", "writer-1");
    write(lease.worktree, { "src/a.txt": "x\n" });
    o.renew(lease);
    assert.deepEqual(epochs, [null, lease.epoch]);
    halted = true;
    assert.throws(() => o.renew(lease), isCode("policy_denied"));
    await assert.rejects(o.submit(lease, PASS), isCode("policy_denied"));
    const receipt = o.exportRecords().findLast((r) => r.schema === "Receipt");
    assert.ok(receipt?.schema === "Receipt");
    assert.deepEqual([receipt.outcome, receipt.reasonCode], ["incomplete", "policy_denied"]);
    assert.deepEqual(o.quarantined()[0]?.files, ["src/a.txt"]);
    // Not charged: a task with one attempt would have failed.
    assert.equal(stateOf(o, "tsk_one"), "pending");
    halted = false;
    await propose(o, "tsk_one", { "src/a.txt": "x\n" });
    assert.equal(stateOf(o, "tsk_one"), "in_review");
  });

  it("finishes nothing during a halt, even a result without files", async () => {
    let halted = false;
    o.close();
    o = await b.open({ authorize: () => ({ allow: !halted, reason: "halted" }) });
    await o.addTasks([b.reader("one")]);
    const lease = await o.acquire("tsk_one", "reader-1");
    halted = true;
    await assert.rejects(o.submit(lease, PASS), isCode("policy_denied"));
    assert.equal(stateOf(o, "tsk_one"), "pending");
  });

  it("lets an owner close a gate, but not open one, during a halt", async () => {
    let halted = false;
    o.close();
    o = await b.open({ authorize: () => ({ allow: !halted, reason: "halted" }) });
    await o.addTasks([b.reader("one", { gates: ["g"] })]);
    decide();
    halted = true;
    b.now += 1000;
    assert.throws(decide, isCode("policy_denied"));
    const decidedBy = { id: "owner-1", role: "owner" } as const;
    const target = gateDigest("synthetic", "g");
    o.decideGate("g", b.decision(target, { kind: "revocation", verdict: "revoke", decidedBy }));
    halted = false;
    await assert.rejects(o.acquire("tsk_one", "reader-1"), isCode("not_ready"));
  });

  it("can refuse at each step, and nothing lands", async () => {
    for (const [action, resource, state] of [
      ["task.lease", "task:tsk_one", "pending"],
      ["repo.write", "path:src/", "pending"],
      ["repo.write", "path:src/a.txt", "pending"],
      ["repo.review", "path:src/a.txt", "in_review"],
      ["repo.promote", "path:src/a.txt", "approved"],
    ] as const) {
      const refused = throughout((q) => q.action === action && q.resource === resource);
      await assert.rejects(refused, /^OrchestratorError: policy_denied: protected_path$/);
      assert.equal(stateOf(o, "tsk_one"), state);
      assert.equal(b.show("src/a.txt"), "a");
      o.close();
      rmSync(join(b.root, "state"), { recursive: true });
      o = await b.open();
    }
  });

  it("is asked again after verification, so a halt in between counts", async () => {
    let halted = false;
    o.close();
    o = await b.open({ authorize: () => ({ allow: !halted, reason: "halted" }) });
    await o.addTasks([b.task("one")]);
    const digest = await propose(o, "tsk_one", { "src/a.txt": "x\n" });
    o.review("tsk_one", b.decision(digest));
    const integrating = o.integrate("tsk_one", b.promotion(digest), () => {
      halted = true;
      return verified();
    });
    await assert.rejects(integrating, isCode("policy_denied"));
    assert.equal(b.show("src/a.txt"), "a");
  });

  it("takes an error or an unclear answer as a refusal", async () => {
    for (const authorize of [
      () => {
        throw new Error("SENTINEL");
      },
      () => Promise.resolve({ allow: true, reason: "x" }),
      () => undefined,
      () => ({ allow: "yes", reason: "SENTINEL text" }),
    ]) {
      o.close();
      o = await b.open({ authorize: authorize as never });
      await o.addTasks([b.reader("one")]);
      await assert.rejects(
        o.acquire("tsk_one", "reader-1"),
        (error: Error) =>
          isCode("policy_denied")(error) && !String(error.stack).includes("SENTINEL"),
      );
    }
    assert.equal(denyAll({} as ActionQuery).allow, false);
  });
});

describe("recovery", () => {
  it("resumes live leases, and expires them if the worker never returns", async () => {
    await o.addTasks([b.task("one")]);
    const lease = await o.acquire("tsk_one", "writer-1");
    write(lease.worktree, { "src/a.txt": "x\n" });
    await reopen();
    assert.deepEqual(o.liveLeases(), [lease]);
    b.now += LEASE_MS;
    await reopen();
    assert.equal(stateOf(o, "tsk_one"), "pending");
    assert.deepEqual(o.quarantined()[0]?.files, ["src/a.txt"]);
    assert.equal(existsSync(lease.worktree), false);
  });

  it("keeps submissions and approvals across a restart", async () => {
    await o.addTasks([b.task("one")]);
    const digest = await propose(o, "tsk_one", { "src/a.txt": "new\n" });
    await reopen();
    assert.match(Buffer.from(o.readDraft("tsk_one")).toString(), /\+new/);
    o.review("tsk_one", b.decision(digest));
    await reopen();
    await o.integrate("tsk_one", b.promotion(digest), verified);
    assert.equal(b.show("src/a.txt"), "new");
  });

  for (const moved of [true, false]) {
    it(`settles an integration cut short ${moved ? "after" : "before"} the branch moved`, async () => {
      await o.addTasks([b.task("one")]);
      const digest = await propose(o, "tsk_one", { "src/a.txt": "new\n" });
      o.review("tsk_one", b.decision(digest));
      const epoch = 1;
      let commit = "";
      // Leaves the state a crash leaves: the intent is recorded and the process is gone.
      await assert.rejects(
        o.integrate("tsk_one", b.promotion(digest), (_, __, revision) => {
          commit = revision;
          return Promise.reject(new Error("killed"));
        }),
      );
      o.close();
      const db = new DatabaseSync(join(b.root, "state/orchestrator.sqlite"));
      const promotion = b.promotion(digest);
      db.prepare("INSERT INTO integrations VALUES (?, ?, ?, ?)").run(
        epoch,
        "tsk_one",
        commit,
        serializeRecord(promotion),
      );
      db.close();
      if (moved) b.git("update-ref", "refs/heads/main", commit);
      o = await b.open();
      assert.equal(stateOf(o, "tsk_one"), moved ? "done" : "approved");
      // The promotion did nothing the first time, so the same one still counts.
      if (!moved) await o.integrate("tsk_one", promotion, verified);
      assert.ok(o.exportRecords().some((r) => r.digest === promotion.digest));
      assert.equal(b.show("src/a.txt"), "new");
    });
  }

  it("frees the directory after a failed open, and refuses state of another version", async () => {
    o.close();
    await assert.rejects(b.open({ gitDir: join(b.root, "absent") }), /ENOENT/);
    const path = join(b.root, "state/orchestrator.sqlite");
    const version = (value: number) => {
      const db = new DatabaseSync(path);
      db.exec(`PRAGMA user_version = ${value}`);
      db.close();
    };
    for (const other of [0, 1, 3]) {
      version(other);
      await assert.rejects(b.open(), isCode("unsupported_state"));
    }
    version(2);
    o = await b.open();
  });

  it("allows one coordinator at a time", async () => {
    await assert.rejects(b.open(), isCode("already_open"));
    await reopen();
  });

  it("keeps a draft whose lease ended while its worktree could not be cleared", async () => {
    await o.addTasks([b.task("one")]);
    const lease = await o.acquire("tsk_one", "writer-1");
    write(lease.worktree, { "src/a.txt": "half\n" });
    o.close();
    const db = new DatabaseSync(join(b.root, "state/orchestrator.sqlite"));
    db.exec("UPDATE leases SET live = 0; UPDATE tasks SET state = 'pending'");
    db.close();
    o = await b.open();
    assert.deepEqual(
      o.quarantined().map((q) => [q.files, q.reason]),
      [[["src/a.txt"], "session_interrupted"]],
    );
    assert.equal(existsSync(lease.worktree), false);
  });

  it("clears up what an interrupted integration left", async () => {
    const left = join(b.root, "state/worktrees/integrate-7");
    mkdirSync(left);
    mkdirSync(`${left}.new`);
    await reopen();
    assert.deepEqual([existsSync(left), existsSync(`${left}.new`)], [false, false]);
  });

  it("exports records that validate, and holds no file content in state", async () => {
    await o.addTasks([b.task("one")]);
    await propose(o, "tsk_one", { "src/a.txt": "SECRET-MARKER\n" });
    const records = o.exportRecords();
    records.forEach(validateRecord);
    assert.deepEqual(
      records.map((r) => r.schema),
      ["Task", "Receipt"],
    );
    assert.doesNotMatch(JSON.stringify(records), /SECRET-MARKER/);
  });
});
