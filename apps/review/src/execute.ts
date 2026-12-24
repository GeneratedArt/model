import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export interface TestOutcome {
  id: string;
  outcome: "pass" | "fail" | "skip" | "todo";
  /** For a failure: an assertion failed, as opposed to a crash or a missing module. */
  assertion: boolean | null;
}

export interface RunResult {
  /** `incomplete`: some listed files never reported an end, so the other results prove little. */
  status: "completed" | "timeout" | "no_tests" | "blocked" | "incomplete";
  exitCode: number | null;
  tests: TestOutcome[];
  coverage: { file: string; covered: number[]; uncovered: number[] }[];
  /** Test files that ran to their end, as `parseReport` found them. */
  files?: string[];
}

export interface RunSpec {
  /** A disposable directory. The process starts there. */
  directory: string;
  /** Test files relative to `directory`. */
  files: string[];
  /** Where the code under test is, for an oracle that lives elsewhere. */
  subject: string;
  coverage: boolean;
  timeoutMs: number;
}

/**
 * Runs tests somewhere. `isolation` states what the host really provides. An isolated runner such as
 * #17 implements this interface. It returns `blocked` when it cannot prove its isolation.
 */
export interface Executor {
  isolation: "none" | "container" | "vm";
  runtime: string;
  run(spec: RunSpec): Promise<RunResult>;
}

const REPORTER = fileURLToPath(new URL("./reporter.ts", import.meta.url));
const MAX_OUTPUT = 16 * 1024 * 1024;

interface Line {
  kind: string;
  id: string;
  outcome: TestOutcome["outcome"];
  assertion: boolean | null;
  file: string;
  covered: number[];
  uncovered: number[];
}

export function parseReport(text: string): Pick<RunResult, "tests" | "coverage" | "files"> {
  const lines = text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Line);
  return {
    tests: lines
      .filter((l) => l.kind === "test")
      .map(({ id, outcome, assertion }) => ({ id, outcome, assertion })),
    coverage: lines
      .filter((l) => l.kind === "coverage")
      .map(({ file, covered, uncovered }) => ({ file, covered, uncovered })),
    files: lines.filter((l) => l.kind === "file").map((l) => l.file),
  };
}

/**
 * Downgrades a run that did not cover every listed file. `node --test` silently drops a file that
 * is absent, lies under a top-level `node_modules` or has a name that reads as a pattern. When the code under
 * test kills it, it ends with code 1 and no failure.
 */
export function requireComplete(spec: RunSpec, result: RunResult): RunResult {
  if (result.status !== "completed") return result;
  const ended = new Set(result.files);
  const failed = result.tests.some((t) => t.outcome === "fail");
  const consistent = result.exitCode === (failed ? 1 : 0);
  return consistent && spec.files.every((f) => ended.has(f))
    ? result
    : { ...result, status: "incomplete" };
}

/**
 * An ordinary process with an empty environment. This is **not** a sandbox: use it only for
 * synthetic tasks from this repository. The gate refuses observed evidence produced this way.
 */
export const localExecutor: Executor = {
  isolation: "none",
  runtime: `node-${process.versions.node}`,
  run: (spec) =>
    new Promise((resolve, reject) => {
      if (spec.files.length === 0) {
        resolve({ status: "no_tests", exitCode: null, tests: [], coverage: [] });
        return;
      }
      const child = spawn(
        process.execPath,
        [
          "--disable-warning=ExperimentalWarning",
          // Otherwise a signal from the code under test would open a debugger in this process.
          "--disable-sigusr1",
          "--test",
          ...(spec.coverage ? ["--experimental-test-coverage"] : []),
          `--test-reporter=${REPORTER}`,
          "--test-reporter-destination=stdout",
          ...spec.files,
        ],
        {
          cwd: spec.directory,
          env: { PATH: "/usr/bin:/bin", HOME: spec.directory, GART_SUBJECT: spec.subject },
          stdio: ["ignore", "pipe", "ignore"],
          // Its own group, so a test's children end with it.
          detached: true,
        },
      );
      const chunks: Buffer[] = [];
      let size = 0;
      let stopped = false;
      const endGroup = () => {
        try {
          if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
        } catch {
          // It has already ended.
        }
      };
      const stop = () => {
        stopped = true;
        endGroup();
      };
      // A test can leave children behind. They must not outlive the run or write after it.
      child.on("exit", endGroup);
      const timer = setTimeout(stop, spec.timeoutMs);
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_OUTPUT) stop();
        else chunks.push(chunk);
      });
      child.on("error", reject);
      child.on("close", (exitCode) => {
        clearTimeout(timer);
        if (stopped) {
          resolve({ status: "timeout", exitCode: null, tests: [], coverage: [] });
          return;
        }
        const report = parseReport(Buffer.concat(chunks).toString("utf8"));
        resolve({
          status: report.tests.length === 0 ? "no_tests" : "completed",
          exitCode,
          ...report,
        });
      });
    }),
};
