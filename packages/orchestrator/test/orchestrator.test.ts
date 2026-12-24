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
import { serializeRecord, validateRecord } from "@generatedart/contracts";
import { gateDigest, type Orchestrator, scopesOverlap, topologicalOrder } from "../src/index.ts";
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
      o.openGate("synthetic", "rights_cleared", b.decision(digest, { kind: "policy" }));
    }, isCode("not_approved"));
    assert.throws(() => {
      o.openGate("synthetic", "other_gate", b.decision(digest, open));
    }, isCode("wrong_target"));
    o.openGate("synthetic", "rights_cleared", b.decision(digest, open));
    assert.equal(o.ready().length, 1);
    b.now += 1000;
    assert.equal(o.ready().length, 0);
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
      isCode("stale_patch"),
    );
    assert.equal(b.head(), theirs);
    await o.refresh();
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
      isCode("stale_patch"),
    );
    // Nobody touched this scope, so the review still stands. Verification runs again.
    await o.integrate("tsk_one", promotion, verified);
    assert.equal(b.show("src/a.txt") + b.show("docs/c.txt"), "newoutside");
  });

  it("does not report a withdrawal once the branch may have moved", async () => {
    await o.addTasks([b.task("one")]);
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
        await assert.rejects(o.acquire("tsk_one", "writer-2"), isCode("not_ready"));
        await integrating;
      },
    );
    assert.equal(stateOf(o, "tsk_one"), "done");
    assert.equal(o.liveLeases().length, 0);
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
    // The branch moves and is refreshed after the intent is stored, just before the update.
    const land = `cd ${b.repo} && echo theirs > src/b.txt && git -c user.name=t -c user.email=t@l commit -qam x`;
    const script = `[[ "$*" == *update-ref* ]] && { (${land}); touch ${b.root}/landed; sleep 0.3; }; git "$@"`;
    await b.withGit(script, async () => {
      const integrating = o.integrate("tsk_one", b.promotion(digest), verified);
      const failed = assert.rejects(integrating, isCode("stale_patch"));
      await until(() => existsSync(join(b.root, "landed")));
      await o.refresh();
      await failed;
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
      const digest = await approve(name);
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
