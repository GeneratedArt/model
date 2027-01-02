import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeRelativePath } from "@generatedart/security-policy";
import { snapshotInput } from "./input.ts";
import { PROFILES, type CurrentExecutionApproval, type RunContext, type Runner } from "./runner.ts";
import type { Job, RunOutcome, RunReceipt } from "./types.ts";

/** What a verifier asks for. The shape matches `Executor` of #18, which this package does not import. */
export interface TestRunSpec {
  /** The tests start in a read-only copy of this directory. */
  directory: string;
  /** Test files relative to `directory`. */
  files: string[];
  /** Where the code under test is. The tests find a copy at `GART_SUBJECT`. */
  subject: string;
  coverage: boolean;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface TestExecutorOptions<Report> {
  context: () => RunContext;
  /** A trusted, self-contained reporter for `node --test`. */
  reporter: string;
  /** Reads what the reporter wrote. The text is untrusted, and an exception blocks the run. */
  parse: (text: string) => Report;
  onReceipt?: (receipt: RunReceipt) => void;
  /** Reads a separately reviewed approval for the assembled evaluator inputs. */
  currentApproval?: (job: Job, inputDigest: string) => CurrentExecutionApproval;
}

/** The job used up a limit. It did run, so this is a result about the job. */
const EXHAUSTED: readonly RunOutcome[] = ["TIMEOUT", "OUTPUT_LIMIT", "OOM_KILLED", "PID_LIMIT"];

const LAUNCHER = `import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
const { files, coverage, subject } = JSON.parse(readFileSync("/input/launcher/job.json", "utf8"));
const seen = "/scratch/.files-" + process.pid;
const { status } = spawnSync(process.execPath, [
  "--disable-warning=ExperimentalWarning", "--disable-sigusr1", "--test",
  ...(coverage ? ["--experimental-test-coverage"] : []),
  "--test-reporter=/input/launcher/reporter.ts", "--test-reporter-destination=stdout",
  "--test-reporter=/input/launcher/files.mjs", "--test-reporter-destination=" + seen, ...files,
], { cwd: "/input/work", env: { ...process.env, GART_SUBJECT: subject }, stdio: ["ignore", "inherit", "ignore"] });
let ran = [];
try { ran = readFileSync(seen, "utf8").split("\\n"); } catch {}
const complete = ran.includes("end") && files.every((f) => ran.includes("file /input/work/" + f));
process.exit(complete ? (status ?? 70) : 71);
`;
/**
 * Notes which files finished, because `node --test` drops some without a word. A file with tests
 * ends in a summary. One that crashed is itself a failure with its path as name. A pass of that
 * kind does not count: the file has no tests, or it called `process.exit` and hid them.
 * The place of a test says nothing: a helper may have defined it.
 */
const FILES = `export default async function* (events) {
  for await (const { type, data } of events) {
    if (type === "test:summary") yield data.file === undefined ? "end\\n" : "file " + data.file + "\\n";
    else if (type === "test:fail" && data.file === "/input/work/" + data.name)
      yield "file " + data.file + "\\n";
  }
}
`;

/**
 * Runs test files in the runner. Anything short of a completed job has no
 * tests in it, so a verifier cannot read a refusal as a result.
 */
export function testExecutor<Report extends { tests: unknown[]; coverage: unknown[] }>(
  runner: Runner,
  options: TestExecutorOptions<Report>,
) {
  type Status = "completed" | "timeout" | "no_tests" | "blocked" | "cancelled";
  type Result = Report & { status: Status; exitCode: number | null };
  const none = (status: Status) =>
    ({ status, exitCode: null, tests: [], coverage: [] }) as unknown as Result;
  let runs = 0;
  return {
    /** "none" when the host has no boundary. Every run is then blocked. */
    isolation: runner.capability.level,
    runtime: PROFILES.profiles["node-verify"]?.toolchain ?? "unknown",
    async run(spec: TestRunSpec): Promise<Result> {
      if (spec.signal?.aborted) return none("cancelled");
      if (spec.files.length === 0) return none("no_tests");
      // `node --test` would expand a pattern, and could then run or skip another file.
      if (spec.files.some((f) => safeRelativePath(f) === null || /^-|[*?[\]{}()!+@]/.test(f)))
        return none("blocked");
      const input = mkdtempSync(join(tmpdir(), "gart-tests-"));
      try {
        // Links are copied as links, and the runner then refuses them.
        const copy = (from: string, name: string) => {
          cpSync(from, join(input, name), { recursive: true, verbatimSymlinks: true });
        };
        copy(spec.directory, "work");
        // `node --test` drops a missing file without a word when another one exists.
        const isFile = (f: string) =>
          lstatSync(join(input, "work", f), { throwIfNoEntry: false })?.isFile() === true;
        if (!spec.files.every(isFile)) return none("blocked");
        const shared = spec.subject === spec.directory;
        if (!shared) copy(spec.subject, "subject");
        mkdirSync(join(input, "launcher"));
        writeFileSync(join(input, "launcher", "run.mjs"), LAUNCHER);
        writeFileSync(join(input, "launcher", "files.mjs"), FILES);
        writeFileSync(join(input, "launcher", "reporter.ts"), readFileSync(options.reporter));
        writeFileSync(
          join(input, "launcher", "job.json"),
          JSON.stringify({
            files: spec.files,
            coverage: spec.coverage,
            subject: shared ? "/input/work" : "/input/subject",
          }),
        );
        const limit = PROFILES.profiles["node-verify"]?.limits.wallMs ?? 0;
        const job: Job = {
          schema: "generatedart.job/v1",
          jobId: `tests-${++runs}`,
          profile: "node-verify",
          entries: ["launcher/run.mjs"],
          artifacts: [],
          limits: { wallMs: Math.min(spec.timeoutMs, limit) },
        };
        const profile = PROFILES.profiles[job.profile];
        const ctx = options.context();
        const result =
          options.currentApproval && profile
            ? await runner.runBound(
                job,
                input,
                ctx,
                options.currentApproval(job, snapshotInput(input, null, profile.limits).digest),
                spec.signal,
              )
            : await runner.run(job, input, ctx, spec.signal);
        const { receipt, evidence } = result;
        options.onReceipt?.(receipt);
        if (receipt.outcome === "CANCELLED" || spec.signal?.aborted) return none("cancelled");
        if (EXHAUSTED.includes(receipt.outcome)) return none("timeout");
        // Any other code means that a file gave no result or that `node --test` was stopped.
        if (
          !evidence ||
          !runner.verifies(result) ||
          (receipt.exitCode !== 0 && receipt.exitCode !== 1)
        )
          return none("blocked");
        const report = options.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(evidence.stdout),
        );
        return {
          ...report,
          status: report.tests.length === 0 ? "no_tests" : "completed",
          exitCode: receipt.exitCode,
        };
      } catch {
        return none("blocked");
      } finally {
        rmSync(input, { recursive: true, force: true });
      }
    },
  };
}
