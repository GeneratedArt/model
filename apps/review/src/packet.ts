import {
  bool,
  code,
  count,
  digest,
  documentKind,
  evidenceClass,
  type Infer,
  int,
  label,
  list,
  nullable,
  obj,
  oneOf,
  outcome,
  principal,
  revision,
  str,
  subject,
  timestamp,
} from "@generatedart/evaluation-protocol";

const path = str(/^[^\0\\]{1,500}$/, "a path");
const testId = str(/^[^\0]{1,1000}$/s, "a test identifier");

/** What a writer may know. */
export const taskSpec = obj({
  id: code,
  statement: str(/^[^\0]{1,4000}$/s, "text"),
  /** Directories, ending in a slash, that hold tests. */
  testDirectories: list(path, 1, 20),
  /** Paths whose expectations the task owner allows to change. Usually empty. */
  expectationChangesAllowed: list(path, 0, 50),
});

/** Held by the verifier. Never shown to the writer. */
export const oracleSpec = obj({
  id: code,
  definedBy: principal,
  /** Oracle tests that must fail at the base because of the defect. Every other one must pass. */
  mustFailAtBase: list(testId, 1, 100),
  /** Known wrong versions of the fix, to measure whether tests notice them. */
  seededDefects: list(
    obj({ id: code, path, find: testId, replace: str(/^[^\0]{0,1000}$/s) }),
    1,
    50,
  ),
});

const finding = obj({ rule: code, path, line: nullable(int(1)) });
const run = obj({
  status: oneOf("completed", "timeout", "no_tests", "blocked", "incomplete"),
  exitCode: nullable(int(-1000, 1000)),
  passed: count,
  failed: list(testId),
  skipped: list(testId),
});

const packet = obj({
  schema: oneOf("PatchPacket"),
  version: oneOf(1),
  evidenceClass,
  createdAt: timestamp,
  subject,
  taskId: code,
  taskDigest: digest,
  author: principal,
  verifiedBy: principal,
  environment: obj({ isolation: oneOf("none", "container", "vm"), runtime: label }),
  patch: obj({
    digest,
    baseTree: revision,
    headTree: nullable(revision),
    files: list(
      obj({
        path,
        status: oneOf("added", "modified", "deleted"),
        mode: str(/^[0-7]{6}$/, "a mode"),
        added: count,
        removed: count,
      }),
    ),
  }),
  oracle: obj({
    id: code,
    digest,
    definedBy: principal,
    /** The patched code runs apart from the tests that judge it and cannot write their results. */
    subjectProcess: oneOf("separate"),
    base: nullable(run),
    head: nullable(run),
  }),
  suite: obj({
    /** The project's own tests load the patched code, so a hostile patch can forge this result. */
    patchCanForgeResults: oneOf(true),
    base: nullable(run),
    head: nullable(run),
    /** The base's own tests against the patched code. null when the patch touched no test. */
    baseTestsOnHead: nullable(run),
    removedTests: list(testId),
    newlySkipped: list(testId),
  }),
  /** Tests the patch adds, and whether each one fails without the fix. */
  regressionTests: list(obj({ id: testId, failsWithoutFix: bool })),
  integrity: list(finding),
  coverage: nullable(
    obj({
      changedLines: count,
      covered: count,
      uncovered: list(obj({ path, line: int(1) })),
      /** Changed lines coverage could not classify, such as comments and files never loaded. */
      unclassified: count,
    }),
  ),
  seededDefects: list(
    obj({
      id: code,
      suite: oneOf("detected", "survived", "not_applied", "not_run"),
      oracle: oneOf("detected", "survived", "not_applied", "not_run"),
    }),
  ),
  security: obj({ findings: list(finding), scanIsNotAReview: oneOf(true) }),
  rollback: obj({
    instructions: str(/^[^\0]{1,1000}$/s),
    /** Reversing the patch was tried and gave back the exact base tree. */
    verified: bool,
  }),
  checks: list(obj({ id: code, required: bool, outcome }), 1, 50),
  digest,
});

export type TaskSpec = Infer<typeof taskSpec>;
export type OracleSpec = Infer<typeof oracleSpec>;
export type PatchPacket = Infer<typeof packet>;
export type RunSummary = Infer<typeof run>;

export const Packet = documentKind<PatchPacket>("patch-packet/v1", packet);
