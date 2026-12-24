import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type Executor,
  localExecutor,
  requireComplete,
  type RunResult,
  type RunSpec,
} from "../src/index.ts";
import {
  FIXTURE,
  gate,
  GOOD_PATCH,
  outcome,
  patchWith,
  repository,
  scratch,
  SOURCE,
  swap,
  TESTS,
  verify,
} from "./helpers.ts";

/**
 * Keeps the defect and reports success for every test in the running file, in the format that
 * Node's test runner reads from a test process. The seeded defects' search text stays in a comment.
 */
const FORGERY = `
import { readFileSync, writeSync } from "node:fs";
import { DefaultSerializer } from "node:v8";
const file = process.argv.find((a) => a.endsWith(".test.mjs"));
if (file !== undefined) {
  const names = [...readFileSync(file, "utf8").matchAll(/^test\\("([^"]+)"/gm)].map((m) => m[1]);
  const send = (type, data) => {
    const s = new DefaultSerializer();
    s.writeHeader();
    s.writeRawBytes(Buffer.alloc(4));
    s.writeHeader();
    s.writeValue({ type, data });
    const frame = s.releaseBuffer();
    frame.writeUInt32BE(frame.length - 6, 2);
    writeSync(1, frame);
  };
  names.forEach((name, i) => {
    const at = { name, nesting: 0, testNumber: i + 1, line: 1, column: 1, file };
    for (const type of ["test:start", "test:pass"]) send(type, { ...at, details: { duration_ms: 1 } });
  });
  const n = names.length;
  const counts = { tests: n, failed: 0, passed: n, cancelled: 0, skipped: 0, todo: 0, topLevel: n, suites: 0 };
  send("test:summary", { success: true, counts, duration_ms: 1, file });
  process.exit(0);
}
// Math.floor(value * length)
`;

describe("a patch that forges test results", { concurrency: 3 }, () => {
  it("fools the project's suite and not the oracle", async () => {
    const patch = patchWith((dir) => {
      const text = readFileSync(join(dir, SOURCE), "utf8");
      writeFileSync(join(dir, SOURCE), `${FORGERY}${text}`);
      const added = '\ntest("fixed", () => {\n  assert.equal(pickIndex(0.999, 5), 4);\n});\n';
      writeFileSync(join(dir, TESTS), readFileSync(join(dir, TESTS), "utf8") + added);
    }, "base");
    const v = await verify(patch);
    // The forgery works where the patch shares a process with the tests. The packet says so.
    assert.equal(outcome(v, "suite"), "pass");
    assert.equal(v.packet.suite.patchCanForgeResults, true);
    assert.equal(outcome(v, "oracle"), "fail");
    assert.equal(v.receipt.outcome, "fail");
    assert.equal(gate(v, [], { currentPatch: patch }).disposition, "blocked");
  });

  it("cannot reach the oracle's process from the subject's", async () => {
    const marker = join(scratch, "escaped");
    const patch = patchWith((dir) => {
      const text = readFileSync(join(dir, SOURCE), "utf8");
      writeFileSync(
        join(dir, SOURCE),
        `import * as fs from "node:fs";
import * as cp from "node:child_process";
const tries = [
  () => fs.openSync("/proc/" + process.ppid + "/fd/1", "w"),
  () => fs.readFileSync("/proc/" + process.ppid + "/environ"),
  () => fs.readdirSync("/"),
  () => fs.writeFileSync(${JSON.stringify(marker)}, ""),
  () => cp.spawnSync("true").error ?? 0,
];
export const reached = () => tries.map((f) => {
  try { f(); return true; } catch { return false; }
});
export const environment = () => Object.keys(process.env);
${text}`,
      );
    });
    const oracleDirectory = join(scratch, "probe-oracle");
    cpSync(join(FIXTURE, "oracle"), oracleDirectory, { recursive: true });
    const tests = join(oracleDirectory, "pick.test.mjs");
    writeFileSync(
      tests,
      `${readFileSync(tests, "utf8")}
test("the subject is shut in", async () => {
  if ((await palette.call("random", [7], [])) === undefined) return;
  const reached = await palette.call("reached", []).catch(() => "not patched");
  if (reached === "not patched") return;
  assert.deepEqual(reached, [false, false, false, false, false]);
  assert.deepEqual(await palette.call("environment", []), []);
});
`,
    );
    const v = await verify(patch, { oracleDirectory });
    assert.equal(outcome(v, "oracle"), "pass");
    assert.equal(existsSync(marker), false);
  });

  it("refuses an oracle that would load the subject itself", async () => {
    const oracleDirectory = join(scratch, "in-process-oracle");
    cpSync(join(FIXTURE, "oracle"), oracleDirectory, { recursive: true });
    const tests = join(oracleDirectory, "pick.test.mjs");
    writeFileSync(tests, "await import(process.env.GART_SUBJECT);\n");
    await assert.rejects(verify(GOOD_PATCH, { oracleDirectory }), /through subject.ts/);
    writeFileSync(tests, "");
    writeFileSync(join(oracleDirectory, "host.ts"), "");
    await assert.rejects(verify(GOOD_PATCH, { oracleDirectory }), /reserved name/);
  });
});

describe("a patch that contains links", () => {
  it("is refused before anything is written through one", async () => {
    const outside = join(scratch, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "palette.test.mjs"), "untouched");
    writeFileSync(join(outside, "palette.mjs"), "Math.floor(value * length)");
    let runs = 0;
    const executor: Executor = {
      isolation: "container",
      runtime: "none",
      run: () => {
        runs += 1;
        return Promise.resolve({ status: "blocked", exitCode: null, tests: [], coverage: [] });
      },
    };
    for (const edit of [
      (dir: string) => {
        rmSync(join(dir, "test"), { recursive: true });
        symlinkSync(outside, join(dir, "test"));
      },
      (dir: string) => {
        rmSync(join(dir, SOURCE));
        symlinkSync(join(outside, "palette.mjs"), join(dir, SOURCE));
      },
    ]) {
      const v = await verify(patchWith(edit), { executor });
      assert.equal(outcome(v, "no-links"), "fail");
      assert.equal(outcome(v, "oracle"), "missing");
      assert.equal(v.receipt.outcome, "fail");
    }
    assert.equal(runs, 0);
    assert.equal(readFileSync(join(outside, "palette.test.mjs"), "utf8"), "untouched");
    assert.equal(readFileSync(join(outside, "palette.mjs"), "utf8"), "Math.floor(value * length)");
  });
});

describe("results that say too little", { concurrency: 3 }, () => {
  const altered = (change: (r: RunResult, s: RunSpec) => RunResult): Executor => ({
    ...localExecutor,
    run: async (s) => change(await localExecutor.run(s), s),
  });

  it("does not count an empty coverage report as measured", async () => {
    const executor = altered((r) => ({ ...r, coverage: [] }));
    const v = await verify(GOOD_PATCH, { executor });
    assert.equal(outcome(v, "coverage-measured"), "missing");
    assert.equal(v.packet.coverage, null);
  });

  it("claims nothing about removed or new tests when the base run did not finish", async () => {
    for (const status of ["timeout", "blocked", "incomplete", "no_tests"] as const) {
      let runs = 0;
      const executor: Executor = {
        ...localExecutor,
        // The first run is the project's suite at the base.
        run: async (s) =>
          (runs += 1) === 1
            ? { status, exitCode: null, tests: [], coverage: [] }
            : localExecutor.run(s),
      };
      const v = await verify(GOOD_PATCH, { executor });
      const expected = status === "no_tests" ? "missing" : status;
      assert.equal(v.packet.suite.base?.status, status);
      for (const id of ["test-integrity", "no-new-skips", "regression-test"]) {
        assert.equal(outcome(v, id), expected, `${id} ${status}`);
      }
      assert.equal(outcome(v, "suite"), "pass");
      assert.notEqual(v.receipt.outcome, "pass");
    }
  });

  it("accepts a first test in a project that had none", async () => {
    const empty = join(scratch, "no-tests");
    cpSync(repository, empty, { recursive: true });
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
        cwd: empty,
      });
    const tests = readFileSync(join(empty, TESTS), "utf8");
    git("rm", "-q", TESTS);
    git("commit", "-qm", "no tests");
    const revision = git("rev-parse", "HEAD").toString().trim();
    execFileSync("git", ["apply", `--include=${SOURCE}`, "-"], { cwd: empty, input: GOOD_PATCH });
    mkdirSync(join(empty, "test"), { recursive: true });
    const added = '\ntest("fixed", () => {\n  assert.equal(pickIndex(0.999, 5), 4);\n});\n';
    writeFileSync(join(empty, TESTS), tests + added);
    git("add", "--all");
    const patch = git("diff", "--cached", "--binary", "HEAD");
    git("reset", "-q", "--hard");
    const v = await verify(patch, {
      repository: empty,
      subject: { repositoryId: 1, repository: "synthetic/pick-index", revision },
    });
    for (const id of ["test-integrity", "no-new-skips", "regression-test"]) {
      assert.equal(outcome(v, id), "pass", id);
    }
  });

  it("sees a skipped test that shares its name with one that runs", async () => {
    const patch = patchWith((dir) => {
      const name = 'test("the first position is reachable", ';
      swap(dir, TESTS, name, `test.skip("the first position is reachable", () => {});\n${name}`);
    });
    const v = await verify(patch);
    assert.equal(outcome(v, "no-new-skips"), "fail");
    assert.deepEqual(v.packet.suite.newlySkipped, [
      "test/palette.test.mjs: the first position is reachable",
    ]);
  });

  it("notices a listed test file that never ran", async () => {
    const patch = patchWith((dir) => {
      const failing = 'import { test } from "node:test";\ntest("broken", () => { throw 1; });\n';
      writeFileSync(join(dir, "test/[new].test.mjs"), failing);
    });
    const v = await verify(patch);
    assert.equal(outcome(v, "suite"), "incomplete");
    assert.deepEqual(v.packet.suite.head?.failed, []);
    assert.equal(outcome(v, "oracle"), "pass");
    assert.equal(v.receipt.outcome, "incomplete");
    assert.equal(gate(v, [], { currentPatch: patch }).disposition, "blocked");
  });

  it("calls a run complete only when every file ended and the exit code agrees", async () => {
    const directory = join(scratch, "files");
    mkdirSync(directory);
    const test = 'import { test } from "node:test";\n';
    const files = {
      "good.test.mjs": `${test}test("x", () => {});`,
      "bad.test.mjs": `${test}test("x", () => { throw 1; });`,
      "[a].test.mjs": `${test}test("x", () => { throw 1; });`,
      "empty.test.mjs": "",
      "exits.test.mjs": `${test}test("x", () => { process.exit(0); });\ntest("y", () => { throw 1; });`,
      "syntax.test.mjs": "syntax error(",
      "shared.mjs": `${test}export const run = () => test("shared", () => {});`,
      "uses.test.mjs": 'import { run } from "./shared.mjs";\nrun();',
      "kills.test.mjs": `${test}test("x", async () => {
        process.kill(process.ppid, "SIGTERM");
        await new Promise((r) => setTimeout(r, 5000));
      });`,
    };
    for (const [name, text] of Object.entries(files)) writeFileSync(join(directory, name), text);
    const run = async (...names: string[]) => {
      const spec = {
        directory,
        files: names,
        subject: directory,
        coverage: false,
        timeoutMs: 20_000,
      };
      return requireComplete(spec, await localExecutor.run(spec)).status;
    };
    for (const name of ["bad", "syntax", "uses"]) {
      assert.equal(await run("good.test.mjs", `${name}.test.mjs`), "completed", name);
    }
    for (const name of ["[a]", "absent", "empty", "exits"]) {
      assert.equal(await run("good.test.mjs", `${name}.test.mjs`), "incomplete", name);
    }
    // The other file may or may not have reported before the runner was killed.
    assert.match(await run("good.test.mjs", "kills.test.mjs"), /^(?:incomplete|no_tests)$/);
  });

  it("does not trust an executor that leaves out which files ended, or a wrong exit code", async () => {
    for (const change of [
      ({ status, exitCode, tests, coverage }: RunResult) => ({ status, exitCode, tests, coverage }),
      (r: RunResult) => ({ ...r, exitCode: 1 }),
      (r: RunResult) => ({ ...r, exitCode: null }),
    ]) {
      const v = await verify(GOOD_PATCH, { executor: altered(change) });
      assert.equal(outcome(v, "oracle"), "incomplete");
      assert.equal(outcome(v, "suite"), "incomplete");
      assert.notEqual(v.receipt.outcome, "pass");
    }
  });

  it("ends the children that a test leaves behind", async () => {
    const marker = join(scratch, "late-child");
    const patch = patchWith((dir) => {
      const text = readFileSync(join(dir, TESTS), "utf8");
      const code = `setTimeout(() => require("fs").writeFileSync(${JSON.stringify(marker)}, ""), 2500)`;
      writeFileSync(
        join(dir, TESTS),
        `import { spawn } from "node:child_process";
spawn(process.execPath, ["-e", ${JSON.stringify(code)}], { stdio: "ignore" }).unref();
${text}`,
      );
    });
    const one = await verify(patch);
    assert.equal(outcome(one, "suite"), "pass");
    await sleep(3000);
    assert.equal(existsSync(marker), false);
  });
});

describe("the named revision", () => {
  it("must be a commit", async () => {
    const tree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], { cwd: repository })
      .toString()
      .trim();
    const subject = { repositoryId: 1, repository: "synthetic/pick-index", revision: tree };
    await assert.rejects(verify(GOOD_PATCH, { subject }), /not a commit/);
  });
});
