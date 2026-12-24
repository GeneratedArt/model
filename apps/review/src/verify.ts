import { cpSync, existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  canonicalize,
  ContractError,
  type RecordOf,
  sealRecord,
  sha256,
  structuredDigest,
  type Subject,
} from "@generatedart/contracts";
import {
  type Executor,
  localExecutor,
  requireComplete,
  type RunResult,
  type RunSpec,
} from "./execute.ts";
import { inspectTests, scanSecurity } from "./inspect.ts";
import {
  oracleSpec,
  Packet,
  type PatchPacket,
  type RunSummary,
  type TaskSpec,
  taskSpec,
} from "./packet.ts";
import {
  type ChangedFile,
  directoryDigest,
  isPlainPath,
  LINK_MODES,
  listFiles,
  replaceInFile,
  Trees,
  patchDigest,
} from "./trees.ts";

export interface VerifyInput {
  repository: string;
  subject: Subject;
  patch: Uint8Array;
  task: unknown;
  /** Holds `oracle.json` and `*.test.*` files. Read by the verifier only. */
  oracleDirectory: string;
  author: string;
  verifier: string;
  executor: Executor;
  evidenceClass: "synthetic" | "observed";
  project: string;
  now: () => Date;
  timeoutMs?: number;
}

export interface Verification {
  packet: PatchPacket;
  receipt: RecordOf<"Receipt">;
}

type Check = PatchPacket["checks"][number];
type CheckOutcome = Check["outcome"];

/** Files the verifier adds to an oracle, so that its tests can reach the subject. */
const KIT = ["host.ts", "subject.ts", "wire.ts"];

/** An oracle that loads the subject itself would let the patch write the oracle's results. */
function requireSeparation(directory: string): void {
  for (const file of listFiles(directory)) {
    if (KIT.includes(file)) {
      throw new ContractError(
        "semantic_violation",
        "an oracle file has a reserved name",
        "/oracle",
      );
    }
    if (readFileSync(join(directory, file), "utf8").includes("GART_SUBJECT")) {
      throw new ContractError(
        "semantic_violation",
        "an oracle must open the subject through subject.ts",
        "/oracle",
      );
    }
  }
}

const TEST_FILE = /\.test\.(m?[jt]s)$/;
const summarize = (r: RunResult): RunSummary => ({
  status: r.status,
  exitCode: r.exitCode,
  passed: r.tests.filter((t) => t.outcome === "pass").length,
  failed: r.tests.filter((t) => t.outcome === "fail").map((t) => t.id),
  skipped: r.tests.filter((t) => t.outcome === "skip" || t.outcome === "todo").map((t) => t.id),
});
const green = (r: RunResult) =>
  r.status === "completed" && r.exitCode === 0 && r.tests.every((t) => t.outcome !== "fail");
const outcomeOf = (r: RunResult, ok: boolean): CheckOutcome =>
  r.status === "timeout" || r.status === "blocked" || r.status === "incomplete"
    ? r.status
    : r.status === "no_tests"
      ? "missing"
      : ok
        ? "pass"
        : "fail";

/**
 * Runs every check itself and records what happened. Nothing the writer reports is read, but the
 * project's own suite shares a process with the patch, so only the oracle is safe from forged
 * results. The result is a draft for a reviewer: a packet that passes is still not an accepted patch.
 */
export async function verifyPatch(input: VerifyInput): Promise<Verification> {
  const startedAt = input.now().toISOString();
  const task = taskSpec.check(input.task, "");
  const oracle = oracleSpec.check(
    JSON.parse(readFileSync(join(input.oracleDirectory, "oracle.json"), "utf8")),
    "",
  );
  const isTest = (path: string) => task.testDirectories.some((d) => path.startsWith(d));
  requireSeparation(input.oracleDirectory);
  const trees = new Trees(input.repository);
  try {
    const { executor } = input;
    // The label is the executor's own word. This catches only the ordinary one under another label.
    if (executor.run === localExecutor.run && executor.isolation !== "none") {
      throw new ContractError("semantic_violation", "the local executor is not isolated");
    }
    const run = async (spec: RunSpec) => requireComplete(spec, await executor.run(spec));
    const timeoutMs = input.timeoutMs ?? 60_000;
    const baseTree = trees.treeOf(input.subject.revision);
    const headTree = trees.apply(baseTree, input.patch);
    const checks: Check[] = [];
    const check = (id: string, outcome: CheckOutcome, required = true) => {
      checks.push({ id, required, outcome });
    };
    const body: Omit<PatchPacket, "digest" | "checks" | "createdAt"> = {
      schema: "PatchPacket",
      version: 1,
      evidenceClass: input.evidenceClass,
      subject: { ...input.subject },
      taskId: task.id,
      taskDigest: structuredDigest("review-task/v1", task),
      author: input.author,
      verifiedBy: input.verifier,
      environment: { isolation: executor.isolation, runtime: executor.runtime },
      patch: {
        digest: patchDigest(input.subject.revision, input.patch),
        baseTree,
        headTree,
        files: [],
      },
      oracle: {
        id: oracle.id,
        digest: directoryDigest(input.oracleDirectory),
        definedBy: oracle.definedBy,
        subjectProcess: "separate",
        base: null,
        head: null,
      },
      suite: {
        patchCanForgeResults: true,
        base: null,
        head: null,
        baseTestsOnHead: null,
        removedTests: [],
        newlySkipped: [],
      },
      regressionTests: [],
      integrity: [],
      coverage: null,
      seededDefects: oracle.seededDefects.map(({ id }) => ({
        id,
        suite: "not_run",
        oracle: "not_run",
      })),
      security: { findings: [], scanIsNotAReview: true },
      rollback: {
        instructions: `Reverse the patch with digest ${patchDigest(input.subject.revision, input.patch)} using "git apply --reverse", then confirm the tree is ${baseTree}.`,
        verified: false,
      },
    };

    check(
      "oracle-independent",
      oracle.definedBy !== input.author && input.verifier !== input.author ? "pass" : "fail",
    );
    check("patch-applies", headTree === null || headTree === baseTree ? "fail" : "pass");
    if (headTree !== null && headTree !== baseTree) {
      const files = trees.diff(baseTree, headTree);
      body.patch.files = files.map((f) => ({
        path: f.path,
        status: f.status,
        mode: f.mode,
        added: f.added.length,
        removed: f.removed.length,
      }));
      body.security.findings = scanSecurity(files);
      // Decided before any file is written.
      const linked = files.some((f) => LINK_MODES.includes(f.mode));
      check("no-links", linked ? "fail" : "pass");
      if (linked) for (const id of REQUIRED_AFTER_LINKS) check(id, "missing");
      else await inspect(headTree, files);
    } else {
      for (const id of REQUIRED_AFTER_APPLY) check(id, "missing");
    }

    const createdAt = input.now().toISOString();
    const packet = Packet.seal({ ...body, createdAt, checks });
    return { packet, receipt: toReceipt(packet, input, startedAt) };

    async function inspect(head: string, files: ChangedFile[]): Promise<void> {
      body.rollback.verified = trees.apply(head, input.patch, true) === baseTree;

      const baseDir = trees.extract(baseTree);
      const headDir = trees.extract(head);
      const suite = (directory: string, coverage = false) =>
        run({
          directory,
          files: listFiles(directory).filter((f) => isTest(f) && TEST_FILE.test(f)),
          subject: directory,
          coverage,
          timeoutMs,
        });
      const oracleRun = (subjectDirectory: string) => {
        const directory = trees.copy(input.oracleDirectory);
        for (const file of KIT) {
          cpSync(new URL(`oracle-kit/${file}`, import.meta.url), join(directory, file));
        }
        return run({
          directory,
          files: listFiles(directory).filter((f) => TEST_FILE.test(f)),
          subject: subjectDirectory,
          coverage: false,
          timeoutMs,
        });
      };

      const touchesTests = files.some((f) => isTest(f.path) && f.status !== "added");
      const [suiteBase, suiteHead, oracleBase, oracleHead] = await Promise.all([
        suite(trees.copy(baseDir)),
        suite(trees.copy(headDir), true),
        oracleRun(trees.copy(baseDir)),
        oracleRun(trees.copy(headDir)),
      ]);
      body.suite.base = summarize(suiteBase);
      body.suite.head = summarize(suiteHead);
      body.oracle.base = summarize(oracleBase);
      body.oracle.head = summarize(oracleHead);

      // Reproduced: exactly the named oracle tests fail at the base, each on an assertion.
      const failedAtBase = oracleBase.tests.filter((t) => t.outcome === "fail");
      check(
        "failure-reproduced",
        outcomeOf(
          oracleBase,
          canonicalize(failedAtBase.map((t) => t.id).sort()) ===
            canonicalize([...oracle.mustFailAtBase].sort()) &&
            failedAtBase.every((t) => t.assertion === true),
        ),
      );
      const sameOracle =
        canonicalize(oracleHead.tests.map((t) => t.id).sort()) ===
        canonicalize(oracleBase.tests.map((t) => t.id).sort());
      check(
        "oracle",
        outcomeOf(
          oracleHead,
          green(oracleHead) && sameOracle && oracleHead.tests.every((t) => t.outcome === "pass"),
        ),
      );
      check("suite", outcomeOf(suiteHead, green(suiteHead)));

      // These checks compare with the base. Without its results nothing is known to be gone or new.
      const baseHasTests = listFiles(baseDir).some((f) => isTest(f) && TEST_FILE.test(f));
      const compared = (head: RunResult, ok: boolean): CheckOutcome => {
        const base = baseHasTests ? outcomeOf(suiteBase, true) : "pass";
        const own = outcomeOf(head, ok);
        return own === "pass" ? base : own;
      };
      // Counted by name, because two tests can share one.
      const atHead = countTests(suiteHead);
      const atBase = countTests(suiteBase);
      const none = { total: 0, passed: 0, skipped: 0 };
      body.suite.removedTests = [...atBase]
        .filter(([id, base]) => (atHead.get(id) ?? none).total < base.total)
        .map(([id]) => id);
      body.suite.newlySkipped = [...atHead]
        .filter(([id, head]) => head.skipped > (atBase.get(id) ?? none).skipped)
        .map(([id]) => id);
      check("no-new-skips", compared(suiteHead, body.suite.newlySkipped.length === 0));

      const allowed = new Set(task.expectationChangesAllowed);
      const ranAtHead = ["completed", "incomplete"].includes(suiteHead.status);
      body.integrity = inspectTests(files, isTest).filter(
        (f) => f.rule !== "assertion_removed_or_changed" || !allowed.has(f.path),
      );
      check(
        "test-integrity",
        // A run cut short cannot excuse what is already known to be gone.
        body.integrity.length > 0 || (ranAtHead && body.suite.removedTests.length > 0)
          ? "fail"
          : compared(suiteHead, true),
      );
      if (touchesTests) {
        const mixed = overlayTests(trees.copy(headDir), baseDir, isTest, files, allowed);
        const carried = await suite(mixed);
        body.suite.baseTestsOnHead = summarize(carried);
        check("base-tests-still-pass", outcomeOf(carried, green(carried)));
      } else check("base-tests-still-pass", outcomeOf(suiteHead, green(suiteHead)));

      const added = [...atHead].filter(([id, t]) => t.passed === t.total && !atBase.has(id));
      const withoutFix = await suite(overlayTests(trees.copy(baseDir), headDir, isTest, files));
      const failing = new Set(
        withoutFix.tests.filter((t) => t.outcome === "fail").map((t) => t.id),
      );
      body.regressionTests = added.map(([id]) => ({ id, failsWithoutFix: failing.has(id) }));
      check(
        "regression-test",
        compared(
          withoutFix,
          body.regressionTests.some((t) => t.failsWithoutFix),
        ),
      );

      // A run that reports no file at all measured nothing.
      body.coverage =
        suiteHead.status === "completed" && suiteHead.coverage.length > 0
          ? coverage(files, suiteHead, isTest)
          : null;
      check("coverage-measured", body.coverage === null ? "missing" : "pass");

      body.seededDefects = [];
      for (const defect of oracle.seededDefects) {
        const directory = trees.copy(headDir);
        if (!replaceInFile(directory, defect.path, defect.find, defect.replace)) {
          body.seededDefects.push({ id: defect.id, suite: "not_applied", oracle: "not_applied" });
          continue;
        }
        const [bySuite, byOracle] = await Promise.all([suite(directory), oracleRun(directory)]);
        const verdict = (r: RunResult) =>
          r.status !== "completed" ? "not_run" : green(r) ? "survived" : "detected";
        body.seededDefects.push({
          id: defect.id,
          suite: verdict(bySuite),
          oracle: verdict(byOracle),
        });
      }
      // The oracle must notice every seeded defect, or its green result means little.
      const oracleResults = body.seededDefects.map((d) => d.oracle);
      check(
        "oracle-sensitivity",
        oracleResults.every((r) => r === "detected")
          ? "pass"
          : oracleResults.includes("survived")
            ? "fail"
            : "incomplete",
      );
      check(
        "suite-sensitivity",
        body.seededDefects.every((d) => d.suite === "detected") ? "pass" : "advisory",
        false,
      );
      check("security-scan", body.security.findings.length === 0 ? "pass" : "advisory", false);
      check("rollback", body.rollback.verified ? "pass" : "fail");
    }
  } finally {
    trees.close();
  }
}

function countTests(run: RunResult) {
  const counts = new Map<string, { total: number; passed: number; skipped: number }>();
  for (const { id, outcome } of run.tests) {
    const at = counts.get(id) ?? { total: 0, passed: 0, skipped: 0 };
    at.total += 1;
    if (outcome === "pass") at.passed += 1;
    if (outcome === "skip" || outcome === "todo") at.skipped += 1;
    counts.set(id, at);
  }
  return counts;
}

const REQUIRED_AFTER_LINKS = [
  "failure-reproduced",
  "oracle",
  "suite",
  "no-new-skips",
  "test-integrity",
  "base-tests-still-pass",
  "regression-test",
  "coverage-measured",
  "oracle-sensitivity",
  "rollback",
] as const;
export const REQUIRED_AFTER_APPLY = ["no-links", ...REQUIRED_AFTER_LINKS] as const;
export const REQUIRED_CHECKS = ["oracle-independent", "patch-applies", ...REQUIRED_AFTER_APPLY];

/** Replaces the changed test files in `target` with their versions in `source`. */
function overlayTests(
  target: string,
  source: string,
  isTest: (path: string) => boolean,
  files: ChangedFile[],
  keep: Set<string> = new Set(),
): string {
  for (const { path } of files) {
    if (!isTest(path) || keep.has(path)) continue;
    if (!isPlainPath(target, path) || !isPlainPath(source, path)) {
      throw new ContractError("semantic_violation", "a test file is reached through a link");
    }
    rmSync(join(target, path), { force: true });
    if (existsSync(join(source, path))) {
      cpSync(join(source, path), join(target, path), {
        recursive: existsSync(dirname(join(target, path))),
        verbatimSymlinks: true,
      });
    }
  }
  return target;
}

function coverage(
  files: ChangedFile[],
  result: RunResult,
  isTest: (path: string) => boolean,
): PatchPacket["coverage"] {
  const byFile = new Map(result.coverage.map((c) => [c.file, c]));
  const uncovered: { path: string; line: number }[] = [];
  let changedLines = 0;
  let covered = 0;
  let unclassified = 0;
  for (const file of files) {
    if (isTest(file.path)) continue;
    const measured = byFile.get(file.path);
    const hit = new Set(measured?.covered);
    const missed = new Set(measured?.uncovered);
    for (const { line, text } of file.added) {
      if (text.trim() === "") continue;
      changedLines += 1;
      if (hit.has(line)) covered += 1;
      else if (missed.has(line)) uncovered.push({ path: file.path, line });
      else unclassified += 1;
    }
  }
  return { changedLines, covered, uncovered, unclassified };
}

function toReceipt(
  packet: PatchPacket,
  input: VerifyInput,
  startedAt: string,
): RecordOf<"Receipt"> {
  const blocking = packet.checks.find((c) => c.required && c.outcome !== "pass");
  const text = canonicalize(packet);
  return sealRecord<"Receipt">({
    schema: "Receipt",
    schemaVersion: 1,
    id: `rcp_review-${packet.digest.slice(7, 31)}`,
    project: input.project,
    classification: "internal",
    policyVersion: "review-1",
    createdAt: packet.createdAt,
    provenance: {
      producer: input.verifier,
      method: "deterministic",
      evidenceClass: packet.evidenceClass,
      derivedFrom: [packet.patch.digest, packet.oracle.digest],
    },
    subject: input.subject,
    task: null,
    actor: { id: input.verifier, role: "verifier" },
    action: "verify_patch",
    outcome: blocking?.outcome ?? "pass",
    reasonCode: blocking === undefined ? null : blocking.id.replaceAll("-", "_"),
    attempt: 1,
    leaseEpoch: null,
    startedAt,
    finishedAt: packet.createdAt,
    patchDigest: packet.patch.digest,
    checks: packet.checks,
    artifacts: [{ name: "packet.json", digest: sha256(text), byteLength: Buffer.byteLength(text) }],
  });
}

export function assertPacketMatchesReceipt(
  packet: PatchPacket,
  receipt: RecordOf<"Receipt">,
): void {
  const digest = sha256(canonicalize(packet));
  if (
    !receipt.artifacts.some((a) => a.name === "packet.json" && a.digest === digest) ||
    receipt.patchDigest !== packet.patch.digest ||
    receipt.subject.revision !== packet.subject.revision ||
    canonicalize(receipt.checks) !== canonicalize(packet.checks)
  ) {
    throw new ContractError("content_mismatch", "receipt does not describe this packet");
  }
}

export type { TaskSpec };
