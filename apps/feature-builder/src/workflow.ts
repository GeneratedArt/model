import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sealRecord, sha256, structuredDigest } from "../../../packages/contracts/src/index.ts";
import {
  Orchestrator,
  Workspace,
  dispatch,
  type Principal,
  type WorkResult,
} from "../../../packages/orchestrator/src/index.ts";
import { mayHandOffPlan, proposePlan, type PlanningContext } from "../../plan/src/index.ts";
import { repairPacket } from "../../repair/src/index.ts";
import { diagnoseCiFailure, type JobIdentity } from "../../repair/src/diagnosis.ts";
import { createReviewPacket, IDENTIFIER, REVISION } from "../../review/src/index.ts";
import {
  BASE_FILES,
  FIXTURE_SCOPES,
  evaluateFixturePatch,
  fixtureCandidateFiles,
  proposeFixturePatch,
  reproduceFixture,
  type Feature,
} from "./index.ts";
import { fixtureGit, readFixture } from "./fixture-git.ts";

export interface FixtureRequest {
  feature: Feature;
  sourceRevision: string;
  maxAttempts: number;
  wallMs: number;
}

const REPO = "GeneratedArt/model";
const FIXTURE_REPO = "synthetic/platform-lab";
const PROJECT = "supervised-fixture";
const POLICY = "fixture-data-only";
const PASS: WorkResult = { outcome: "pass", reasonCode: null, checks: [] };
const principals: readonly Principal[] = [
  { id: "fixture-planner", role: "reader", profiles: ["engineering-plan"] },
  { id: "fixture-tester", role: "runner", profiles: ["fixture-baseline"] },
  { id: "fixture-implementer", role: "writer", profiles: ["fixture-patch"] },
];
type PlanDecision = Parameters<typeof mayHandOffPlan>[2];

export function draftFixturePlan(request: FixtureRequest, context: PlanningContext) {
  if (
    !Object.hasOwn(FIXTURE_SCOPES, request.feature) ||
    !REVISION.test(request.sourceRevision) ||
    !Number.isSafeInteger(request.maxAttempts) ||
    request.maxAttempts < 1 ||
    request.maxAttempts > 3 ||
    !Number.isSafeInteger(request.wallMs) ||
    request.wallMs < 1000 ||
    request.wallMs > 30000
  )
    return { status: "blocked", reason: "fixture-budget-or-scope" } as const;
  const paths = FIXTURE_SCOPES[request.feature];
  return proposePlan(
    {
      schema: "generatedart.plan-request/v1",
      destination: REPO,
      base: request.sourceRevision,
      key: request.feature,
      limits: { maxAttempts: request.maxAttempts, wallMs: request.wallMs },
      citations: [
        {
          repository: REPO,
          revision: request.sourceRevision,
          path:
            request.feature === "render-framing"
              ? "labs/concept-images/src/composition.ts"
              : "labs/platform-twin/src/index.ts",
          firstLine: 3,
          lastLine: 20,
        },
      ],
      tasks: [
        {
          id: "reproduce",
          dependsOn: [],
          paths,
          counterpart: "worker",
          checks: ["baseline"],
          effortHours: [1, 1],
          risk: "low",
        },
        {
          id: "propose",
          dependsOn: ["reproduce"],
          paths,
          counterpart: "worker",
          checks: ["feature"],
          effortHours: [1, 2],
          risk: "low",
        },
        {
          id: "verify",
          dependsOn: ["propose"],
          paths,
          counterpart: "migration",
          checks: ["feature", "rollback"],
          effortHours: [1, 2],
          risk: "low",
        },
      ],
    },
    context,
  );
}

function fixtureTasks(request: FixtureRequest, base: string, plan: string) {
  const common = {
    schema: "Task" as const,
    schemaVersion: 1 as const,
    project: PROJECT,
    classification: "internal" as const,
    policyVersion: POLICY,
    createdAt: "2026-01-01T00:00:00.000Z",
    provenance: {
      producer: "fixture-workflow",
      method: "deterministic" as const,
      evidenceClass: "synthetic" as const,
      derivedFrom: [plan],
    },
    subject: { repository: FIXTURE_REPO, repositoryId: 1, revision: base },
    purpose: "synthetic_fixture",
    gates: [],
    limits: {
      maxAttempts: request.maxAttempts,
      timeoutMs: request.wallMs,
      maxTokens: null,
      maxCostMicros: 0,
    },
  };
  return [
    sealRecord<"Task">({
      ...common,
      id: "tsk_fixture-plan",
      title: "Resolve the approved plan and source",
      profile: "engineering-plan",
      role: "reader",
      dependsOn: [],
      fileScopes: [],
      allowedTools: [],
      requiresReview: false,
    }),
    sealRecord<"Task">({
      ...common,
      id: "tsk_fixture-baseline",
      title: "Reproduce the fixture requirement",
      profile: "fixture-baseline",
      role: "runner",
      dependsOn: ["tsk_fixture-plan"],
      fileScopes: [],
      allowedTools: [],
      requiresReview: false,
    }),
    sealRecord<"Task">({
      ...common,
      id: "tsk_fixture-patch",
      title: "Prepare declarative fixture patch",
      profile: "fixture-patch",
      role: "writer",
      dependsOn: ["tsk_fixture-baseline"],
      fileScopes: [...FIXTURE_SCOPES[request.feature]],
      allowedTools: ["write_fixture"],
      requiresReview: true,
    }),
  ];
}

interface WorkflowOptions {
  /** Existing private scratch parent. All Git operations affect a newly created child only. */
  scratch: string;
  /** Retrieved by the host from its independent plan-review channel. */
  approval: PlanDecision;
  /** A finite queue of data-only proposals. Unknown shapes are refused without execution. */
  proposals?: (base: string, feature: Feature) => readonly unknown[];
  signal?: AbortSignal;
}

export async function buildFixture(
  request: FixtureRequest,
  context: () => PlanningContext,
  options: WorkflowOptions,
) {
  const planned = draftFixturePlan(request, context());
  if (
    planned.status !== "draft" ||
    options.approval?.writer !== "fixture-implementer" ||
    !mayHandOffPlan(planned, draftFixturePlan(request, context()), options.approval)
  )
    return { status: "blocked", reason: "current-plan-approval-required", plan: planned } as const;
  const started = performance.now();
  const timeout = AbortSignal.timeout(request.wallMs);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  const cancelled = (): boolean => signal.aborted;
  if (cancelled()) return { status: "blocked", reason: "cancelled", plan: planned } as const;
  const root = mkdtempSync(join(options.scratch, "fixture-build-"));
  try {
    const repo = fixtureGit(root);
    const scopes: readonly string[] = FIXTURE_SCOPES[request.feature];
    const proposals =
      options.proposals === undefined
        ? [proposeFixturePatch(repo.base, request.feature)]
        : options.proposals(repo.base, request.feature);
    if (proposals.length === 0 || proposals.length > request.maxAttempts)
      return { status: "blocked", reason: "candidate-budget", plan: planned } as const;
    const tasks = fixtureTasks(
      { ...request, maxAttempts: proposals.length },
      repo.base,
      planned.draft,
    );
    const coordinator = await Orchestrator.open({
      dir: join(root, "state"),
      gitDir: repo.gitDir,
      branch: "fixture",
      project: PROJECT,
      repository: FIXTURE_REPO,
      repositoryId: 1,
      writable: true,
      principals,
      leaseMs: 2000,
      profiles: {
        "engineering-plan": "reader",
        "fixture-baseline": "runner",
        "fixture-patch": "writer",
      },
      authorize(query) {
        const [planner, tester, writer] = principals;
        const unchanged = mayHandOffPlan(
          planned,
          draftFixturePlan(request, context()),
          options.approval,
        );
        const isPlanner = query.principal.id === planner?.id && query.task?.id === tasks[0]?.id;
        const isTester = query.principal.id === tester?.id && query.task?.id === tasks[1]?.id;
        const isWriter = query.principal.id === writer?.id && query.task?.id === tasks[2]?.id;
        const allowed =
          query.action === "task.lease"
            ? isPlanner || isTester || isWriter
            : query.action === "repo.write" &&
              isWriter &&
              scopes.some((path) => query.resource === "path:" + path);
        return { allow: !signal.aborted && unchanged && allowed, reason: "fixture_scope" };
      },
    });
    try {
      await coordinator.addTasks(tasks);
      const attempts: { attempt: number; result: string; failedChecks: readonly string[] }[] = [];
      const report = await dispatch(coordinator, {
        principals,
        heartbeatMs: 200,
        signal,
        pinnedBases: new Map(tasks.map((task) => [task.id, repo.base])),
        workers: {
          "engineering-plan": ({ baseRevision }) =>
            Promise.resolve(
              baseRevision === repo.base &&
                mayHandOffPlan(planned, draftFixturePlan(request, context()), options.approval)
                ? PASS
                : { outcome: "blocked", reasonCode: "stale_plan", checks: [] },
            ),
          async "fixture-baseline"({ worktree }) {
            const red = await reproduceFixture(request.feature, readFixture(worktree));
            const expected = red.checks.every(
              ({ id, verdict }) => verdict === (id === "feature" ? "fail" : "pass"),
            );
            return expected
              ? PASS
              : { outcome: "blocked", reasonCode: "baseline_not_reproduced", checks: [] };
          },
          async "fixture-patch"(job) {
            const proposal = proposals[job.attempt - 1];
            const candidate = fixtureCandidateFiles(proposal, repo.base);
            if (candidate === null || candidate.feature !== request.feature) {
              attempts.push({ attempt: job.attempt, result: "patch-boundary", failedChecks: [] });
              return { outcome: "fail", reasonCode: "patch_boundary", checks: [] };
            }
            const checked = await evaluateFixturePatch(proposal, repo.base, job.signal);
            const ready = checked.status === "evaluated" && checked.packet.state === "ready";
            if (!ready) {
              attempts.push({
                attempt: job.attempt,
                result: "oracle-rejected",
                failedChecks:
                  checked.status === "evaluated"
                    ? checked.packet.runs.candidate.checks
                        .filter(({ verdict }) => verdict !== "pass")
                        .map(({ id }) => id)
                    : [],
              });
              return { outcome: "fail", reasonCode: "fixture_tests_failed", checks: [] };
            }
            job.signal.throwIfAborted();
            for (const path of candidate.paths)
              writeFileSync(
                join(job.worktree, path),
                candidate.files[path as keyof typeof BASE_FILES],
              );
            attempts.push({ attempt: job.attempt, result: "submitted", failedChecks: [] });
            return PASS;
          },
        },
      });
      const submission = coordinator.submission("tsk_fixture-patch");
      const stopped = cancelled();
      if (submission === null || stopped)
        return {
          status: "blocked",
          reason: stopped ? "cancelled" : "no-candidate",
          plan: planned,
          attempts,
          report,
        } as const;
      const diff = Buffer.from(coordinator.readDraft(submission.taskId));
      if (
        repo.head() !== repo.base ||
        submission.baseRevision !== repo.base ||
        diff.length > 3072 ||
        structuredDigest("patch/v1", { baseRevision: repo.base, diff: sha256(diff) }) !==
          submission.digest
      )
        return { status: "blocked", reason: "stale-draft", plan: planned, attempts } as const;
      const evidence = await verifyFixture(
        repo,
        root,
        request,
        planned.draft,
        submission.author,
        submission.files,
        diff,
        submission.digest,
        signal,
      );
      if (!mayHandOffPlan(planned, draftFixturePlan(request, context()), options.approval))
        return { status: "blocked", reason: "stale-plan", plan: planned, attempts } as const;
      return {
        status: evidence.packet.state === "ready" ? "ready-for-human-review" : "blocked",
        evidenceClass: "synthetic",
        plan: planned,
        attempts,
        report,
        sourceRevision: request.sourceRevision,
        fixtureRepository: FIXTURE_REPO,
        coordinatorRecords: coordinator
          .exportRecords()
          .map(({ schema, digest }) => ({ schema, digest })),
        elapsedMs: Math.round(performance.now() - started),
        metrics: {
          candidates: attempts.length,
          rejected: attempts.filter(({ result }) => result !== "submitted").length,
          candidatesWithRegressions: attempts.filter(({ failedChecks }) =>
            failedChecks.some((check) => check !== "feature"),
          ).length,
          repairAttempts: Math.max(0, attempts.length - 1),
          humanReviews: 0,
          requiredHumanReviews: 1,
        },
        diff: diff.toString("utf8"),
        ...evidence,
      } as const;
    } finally {
      coordinator.close();
    }
  } catch {
    return {
      status: "blocked",
      reason: cancelled() ? "cancelled" : "fixture-or-verification-unavailable",
      plan: planned,
    } as const;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function verifyFixture(
  repo: ReturnType<typeof fixtureGit>,
  root: string,
  request: FixtureRequest,
  plan: string,
  author: string,
  paths: readonly string[],
  diff: Buffer,
  patch: string,
  signal: AbortSignal,
) {
  if (!IDENTIFIER.test(author)) throw new Error("invalid-fixture-author");
  const review = new Workspace(repo.gitDir, join(root, "evaluation"));
  const original = await review.create("base", repo.base);
  const candidate = await review.create("candidate", repo.base);
  const head = await review.commitPatch(
    "candidate",
    repo.base,
    diff,
    "Synthetic fixture candidate",
  );
  const reconstructed = await review.collect("candidate", repo.base);
  const scope: readonly string[] = FIXTURE_SCOPES[request.feature];
  if (
    reconstructed.digest !== patch ||
    JSON.stringify(reconstructed.files) !== JSON.stringify(paths) ||
    reconstructed.files.some((path) => !scope.includes(path))
  )
    throw new Error("fixture-scope-mismatch");
  const reversed = await review.create("reversed", head);
  const reversal = repo.reverse(head, repo.base);
  const rollbackCommit = await review.commitPatch(
    "reversed",
    head,
    reversal,
    "Synthetic fixture rollback",
  );
  signal.throwIfAborted();
  const base = await reproduceFixture(request.feature, readFixture(original));
  const updated = await reproduceFixture(request.feature, readFixture(candidate));
  const rollback = await reproduceFixture(request.feature, readFixture(reversed));
  if (repo.head() !== repo.base || repo.tree(rollbackCommit) !== repo.tree(repo.base))
    throw new Error("fixture-rollback-mismatch");
  const identity = {
    base: repo.base,
    head,
    oracle: base.oracle,
    environment: base.environment,
    policy: structuredDigest("supervised-fixture-policy/v1", { plan, request }),
  };
  const checkout = { baseTree: base.tree, headTree: updated.tree, patch };
  const packet = createReviewPacket({
    subject: { ...identity, ...checkout, repository: REPO, author, paths },
    current: identity,
    checkout,
    scope: FIXTURE_SCOPES[request.feature],
    requirements: base.checks.map(({ id }) => id),
    regression: "feature",
    evidenceClass: "synthetic",
    runs: { base, candidate: updated, rollback },
  });
  const dependencyLock = sha256("Synthetic lab using pinned Node and bundled SQLite");
  const repair = repairPacket({
    base: repo.base,
    head,
    dependencyLock,
    review: packet,
    currentReview: false,
    attempts: [base, updated].map((run, i) => ({
      head: i === 0 ? repo.base : head,
      check: "feature",
      outcome: run.checks.find(({ id }) => id === "feature")?.verdict ?? "blocked",
      evidence: run.checks.find(({ id }) => id === "feature")?.artifact ?? null,
      oracle: run.oracle,
      environment: run.environment,
      dependencyLock,
      frames: [],
      rollbackVerified: i === 1,
    })),
  });
  const baseline = base.checks.find(({ id }) => id === "feature");
  if (baseline?.verdict !== "fail") throw new Error("baseline-not-reproduced");
  const job: JobIdentity = {
    repository: REPO,
    testedSha: repo.base,
    workflow: ".github/workflows/ci.yml",
    runId: 1,
    attempt: 1,
    jobId: 1,
  };
  const log = Buffer.from(`TAP version 13\nnot ok 1 - ${baseline.id}\n# tests 1\n# fail 1\n`);
  const diagnosis = await diagnoseCiFailure(
    job,
    {
      resolveJob: () =>
        Promise.resolve({
          identity: job,
          conclusion: "failure",
          digest: sha256(log),
          evidenceClass: "synthetic",
        }),
      readLog: () => Promise.resolve(log),
      hasSource: () => false,
    },
    signal,
  );
  signal.throwIfAborted();
  return {
    packet,
    repair,
    diagnosis,
    scopeReview: {
      evidenceClass: "synthetic",
      paths: reconstructed.files,
      patch: reconstructed.digest,
      otherOwnerCheck: updated.checks.find(({ id }) => id === "other-owner")?.verdict === "pass",
    },
    pullRequestDraft: {
      title: `Synthetic fixture change for ${request.feature}`,
      repository: FIXTURE_REPO,
      sourceRevision: request.sourceRevision,
      base: repo.base,
      head,
      reviewPacket: packet.digest,
      approval: "required",
    },
    trees: {
      base: repo.tree(repo.base),
      candidate: repo.tree(head),
      rollback: repo.tree(rollbackCommit),
    },
    rollback: { commit: rollbackCommit, diff: reversal.toString("utf8") },
  };
}
