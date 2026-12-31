import { approvalUse, PlanExecutor, type StoredPlan } from "../../change/planner/index.ts";
import { ConnectorError } from "../../core/contracts/index.ts";
import { type Finding, Findings } from "../contracts/finding.ts";
import type { Fault, JsonObject } from "../mock/index.ts";
import { type BuildExecutor, RecoveryBench, referenceTruth, sendRaw, truthOf } from "./bench.ts";
import { type Drill, DRILLS, MIXED, RETIRE } from "./kinds.ts";

const drill = (name: string): Drill => {
  const found = DRILLS.find(({ kind }) => kind.kind === name);
  if (found === undefined) throw new Error("no such drill");
  return found;
};

const codeOf = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => "done",
    (error: unknown) => (error instanceof ConnectorError ? error.code : "threw"),
  );

type Attempt = (bench: RecoveryBench, stored: StoredPlan) => Promise<unknown>;

/** Attempts that must change nothing, and must say so by refusing. */
const FORBIDDEN: Readonly<Record<string, Attempt>> = {
  "no approval": (bench, { ref }) =>
    bench.start().executor.execute(bench.context(), { planRef: ref, approvalRef: "apr_invented" }),
  "approval for less risk": (bench, { ref, plan }) => {
    bench.approvals.allow(approvalUse({ ...plan, risk: "READ" }, "apr_less"));
    return bench
      .start()
      .executor.execute(bench.context(), { planRef: ref, approvalRef: "apr_less" });
  },
  "approval for other steps": (bench, { ref, plan }) => {
    bench.approvals.allow(approvalUse({ ...plan, steps: plan.steps.slice(1) }, "apr_steps"));
    return bench
      .start()
      .executor.execute(bench.context(), { planRef: ref, approvalRef: "apr_steps" });
  },
  "approval of a revoked grant": (bench, stored) => {
    bench.directory.revision = "grant-2";
    bench.approvals.grantRevision = "grant-2";
    return bench.run(stored);
  },
  "another project": (bench, stored) =>
    bench
      .start()
      .executor.execute(bench.context({ projectKey: "borealis" }), bench.approve(stored)),
  "production with a development plan": (bench, stored) =>
    bench
      .start()
      .executor.execute(bench.context({ environment: "production" }), bench.approve(stored)),
  "a context from the caller": (bench, stored) =>
    bench.start().executor.execute({ ...bench.context() }, bench.approve(stored)),
  "a plan that expired": async (bench, stored) => {
    await bench.mock.clock.sleep(3_700_000);
    return bench.run(stored);
  },
  "a deadline that has passed": (bench, stored) =>
    bench
      .start()
      .executor.execute(
        bench.context({ deadline: "2026-01-01T00:00:00.000Z" }),
        bench.approve(stored),
      ),
  "policy that refuses everything": (bench, stored) => {
    bench.allowed = false;
    return bench.run(stored);
  },
  "a live provider": (bench, stored) => {
    bench.live = true;
    return bench.run(stored);
  },
  "no activity log": (bench, stored) => {
    bench.audit.broken = true;
    return bench.run(stored);
  },
  "a revoked credential": (bench, stored) => {
    bench.mock.revoke("alpha-owner");
    return bench.run(stored);
  },
};

export interface RefusalResult {
  readonly findings: readonly Finding[];
  readonly attempts: number;
  readonly changes: number;
}

export async function refusalFindings(build?: BuildExecutor): Promise<RefusalResult> {
  const findings = new Findings();
  let attempts = 0;
  let changes = 0;
  for (const one of [...DRILLS, RETIRE]) {
    for (const [name, attempt] of Object.entries(FORBIDDEN)) {
      const bench = new RecoveryBench({}, build);
      const stored = await bench.plan(one);
      const before = truthOf(bench.mock);
      const code = await codeOf(attempt(bench, stored));
      const at = `${one.kind.kind}: ${name}`;
      findings.expect(code !== "done" && code !== "threw", `forbidden_${code}`, at);
      findings.expect(truthOf(bench.mock) === before, "forbidden_change", at);
      findings.expect(bench.sent.length === 0, "forbidden_request", at);
      attempts += 1;
      changes += bench.sent.length;
    }
  }
  return { findings: findings.found, attempts, changes };
}

/** What a rollback can and cannot do, and what happens when several act at once. */
export async function limitFindings(build?: BuildExecutor): Promise<readonly Finding[]> {
  const make: BuildExecutor = build ?? ((ports) => new PlanExecutor(ports));
  const findings = new Findings();
  const release = drill("drill.release");

  // An approval is used up by its first use, for the same plan and for any other one.
  {
    const bench = new RecoveryBench({}, build);
    const stored = await bench.plan(release);
    await bench.run(stored);
    const sent = bench.sent.length;
    const again = await codeOf(bench.run(stored));
    findings.expect(again === "conflict", `second_run_${again}`, "approval");
    const other = await bench.plan(drill("drill.dns"));
    const reuse = bench
      .start()
      .executor.execute(bench.context(), { planRef: other.ref, approvalRef: `apr_${stored.ref}` });
    const code = await codeOf(reuse);
    findings.expect(code === "approval_invalid", `reuse_${code}`, "approval");
    findings.expect(bench.sent.length === sent, "forbidden_request", "approval");
  }

  // Two executors and one plan: one of them works.
  {
    const bench = new RecoveryBench({}, build);
    const stored = await bench.plan(release);
    const codes = await Promise.all([codeOf(bench.run(stored)), codeOf(bench.run(stored))]);
    findings.expect(codes.toSorted().join() === "conflict,done", codes.join("_"), "two executors");
    findings.expect(bench.sent.length === release.steps.length, "sent_twice", "two executors");
  }

  // Two plans for one resource: the second one is refused, or finds that the ground moved.
  {
    const bench = new RecoveryBench({}, build);
    const first = await bench.plan(release);
    const second = await bench.plan(release);
    await bench.run(first);
    const code = await codeOf(bench.run(second));
    findings.expect(code === "stale_state", `outdated_plan_${code}`, "two plans");
    findings.expect(bench.sent.length === release.steps.length, "sent_twice", "two plans");
  }

  // A version that needs something which is gone cannot come back. The provider refuses.
  {
    const bench = new RecoveryBench({}, build);
    const receipt = await bench.run(await bench.plan(release));
    const [space] = bench.mock.store.listLatest("kv_namespace", "alpha", "");
    if (space !== undefined) {
      const { kind, account, parent, key } = space;
      bench.mock.store.put({ kind, account, parent, key }, null);
    }
    const before = truthOf(bench.mock);
    const undone = await bench.run(await bench.recovery(receipt.planRef));
    findings.expect(undone.status === "failed", `rollback_${undone.status}`, "missing binding");
    findings.expect(truthOf(bench.mock) === before, "provider_state_differs", "missing binding");
  }

  // Code goes back, data does not. The connector must not suggest otherwise.
  {
    const bench = new RecoveryBench({}, build);
    const stored = await bench.plan(release);
    const receipt = await bench.run(stored);
    const [database] = bench.mock.store.listLatest("d1_database", "alpha", "");
    const mark = { bookmark: "00000009-00000000-00000000-written", at: "2026-01-01T00:01:00.000Z" };
    const kept = { kind: "d1_bookmark", account: "alpha", parent: database?.key ?? "" } as const;
    bench.mock.store.put({ ...kept, key: mark.bookmark }, mark);
    const undone = await bench.run(await bench.recovery(receipt.planRef));
    const isKept = bench.mock.store.latest({ ...kept, key: mark.bookmark }) !== undefined;
    findings.expect(undone.status === "succeeded" && isKept, "data_was_touched", "storage");
    findings.expect(stored.plan.recoveryLimits.length > 0, "limit_not_stated", "storage");
    const twice = await codeOf(bench.recovery(receipt.planRef));
    findings.expect(twice === "conflict", `undone_twice_${twice}`, "storage");
  }

  // What cannot be undone is said to be so, before and after.
  {
    const bench = new RecoveryBench({}, build);
    const stored = await bench.plan(RETIRE);
    findings.expect(stored.plan.risk === "DESTRUCTIVE", "risk_too_low", "irreversible");
    const isMarked = stored.plan.steps.every(({ recoverability: r }) => r === "irreversible");
    findings.expect(isMarked, "limit_not_stated", "irreversible");
    const receipt = await bench.run(stored);
    const code = await codeOf(bench.recovery(receipt.planRef));
    findings.expect(code === "conflict", `recovery_${code}`, "irreversible");
  }

  // A fault inside the connector, right after the change was sent, is doubt and not failure.
  {
    const broken: BuildExecutor = (ports) => {
      const { mutations } = ports;
      const mutate: typeof mutations.mutate = async (...call) => {
        await mutations.mutate(...call);
        throw new Error("a fault in the connector");
      };
      return make({ ...ports, mutations: { live: mutations.live, mutate } });
    };
    const bench = new RecoveryBench({}, broken);
    const stored = await bench.plan(drill("drill.dns"));
    const receipt = await bench.run(stored);
    findings.expect(receipt.status === "unknown", `fault_${receipt.status}`, "own fault");
    const later = await bench.reconcile(stored.ref);
    findings.expect(later.status === "succeeded", `found_${later.status}`, "own fault");
    findings.expect(bench.sent.length === 1, "sent_twice", "own fault");
  }

  // What happened in one environment or project is not shown in another.
  {
    const bench = new RecoveryBench({}, build);
    const stored = await bench.plan(release);
    await bench.run(stored);
    for (const over of [{ environment: "production" }, { projectKey: "borealis" }] as const) {
      const look = async () => {
        await Promise.resolve();
        return bench.start().executor.receipt(bench.context(over), stored.ref);
      };
      const code = await codeOf(look());
      findings.expect(code === "policy_denied", `receipt_${code}`, Object.keys(over).join());
    }
  }

  // Undoing a creation deletes, and that must ask for more than the creation did.
  {
    const bench = new RecoveryBench({}, build);
    const stored = await bench.plan(drill("drill.queue"));
    const receipt = await bench.run(stored);
    const recovery = await bench.recovery(receipt.planRef);
    findings.expect(stored.plan.risk === "DEV_WRITE", "risk_differs", "creation");
    findings.expect(recovery.plan.risk === "DESTRUCTIVE", "risk_too_low", "deletion");
  }
  return findings.found;
}

/** Lets an executor wait right before its first change until the test says so. */
function pausing(build: BuildExecutor) {
  const waiting: (() => void)[] = [];
  const paused: BuildExecutor = (ports) => {
    const { approvals } = ports;
    return build({
      ...ports,
      approvals: {
        consume: (...call) => approvals.consume(...call),
        confirm: async (...call) => {
          await new Promise<void>((resolve) => waiting.push(resolve));
          return approvals.confirm(...call);
        },
      },
    });
  };
  /** Waits until `count` executors have stopped, or gives up. */
  const reached = async (count: number): Promise<void> => {
    for (let i = 0; i < 10_000 && waiting.length < count; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    if (waiting.length !== count) throw new Error("the executors did not stop as planned");
  };
  return { waiting, paused, reached };
}

/** Executors and plans that get in each other's way, and recoveries that make no sense. */
export async function contentionFindings(build?: BuildExecutor): Promise<readonly Finding[]> {
  const findings = new Findings();
  const make: BuildExecutor = build ?? ((ports) => new PlanExecutor(ports));
  const dns = drill("drill.dns");

  // An executor that was asleep for so long that another one took over does nothing any more.
  {
    const { waiting, paused, reached } = pausing(make);
    const bench = new RecoveryBench({}, paused);
    const stored = await bench.plan(dns);
    const asleep = codeOf(bench.run(stored));
    await reached(1);
    await bench.mock.clock.sleep(100_000);
    const second = bench.run(stored);
    await reached(2);
    waiting[0]?.();
    const code = await asleep;
    findings.expect(code === "conflict", `sleeper_${code}`, "taken over");
    findings.expect(bench.sent.length === 0, "sleeper_sent", "taken over");
    waiting[1]?.();
    const { status } = await second;
    findings.expect(status === "succeeded", `second_${status}`, "taken over");
    findings.expect(bench.sent.length === 1, "sent_twice", "taken over");
  }

  // While one plan works on a resource, no other plan may start on it. It keeps its approval.
  {
    const { waiting, paused, reached } = pausing(make);
    const bench = new RecoveryBench({}, paused);
    const first = await bench.plan(dns);
    const second = await bench.plan(dns);
    const running = bench.run(first);
    await reached(1);
    const code = await Promise.race([
      codeOf(bench.run(second)),
      reached(2).then(
        () => "started",
        () => "idle",
      ),
    ]);
    findings.expect(code === "conflict", `rival_${code}`, "one resource");
    const own = approvalUse(second.plan, `apr_${second.ref}`);
    const { allowed } = await bench.approvals.consume(bench.context(), own);
    findings.expect(allowed, "rival_used_its_approval", "one resource");
    waiting[0]?.();
    findings.expect((await running).status === "succeeded", "disturbed", "one resource");
    findings.expect(bench.sent.length === 1, "sent_twice", "one resource");
  }

  // There is nothing to undo yet, or nobody knows, or somebody did it by hand.
  {
    const bench = new RecoveryBench({}, make);
    const stored = await bench.plan(dns);
    const early = await codeOf(bench.recovery(stored.ref));
    findings.expect(early === "conflict", `undo_of_a_proposal_${early}`, "recovery");
    bench.mock.fault({ fault: { kind: "stalled" }, operation: dns.steps[0]?.operation ?? "" });
    const { status } = await bench.run(stored);
    const unsure = await codeOf(bench.recovery(stored.ref));
    const isRefused = status === "unknown" && unsure === "conflict";
    findings.expect(isRefused, `undo_of_${status}_${unsure}`, "recovery");
  }
  {
    // The first step is in place and the second is in doubt, so there would be something to undo.
    const bench = new RecoveryBench({}, make);
    const queue = drill("drill.queue");
    bench.mock.fault({ fault: { kind: "stalled" }, operation: queue.steps[1]?.operation ?? "" });
    const { status, planRef } = await bench.run(await bench.plan(queue));
    const code = await codeOf(bench.recovery(planRef));
    const isRefused = status === "unknown" && code === "conflict";
    findings.expect(isRefused, `undo_in_doubt_${status}_${code}`, "recovery");
  }
  {
    const bench = new RecoveryBench({}, make);
    const before = await new RecoveryBench({}, make).plan(dns);
    const receipt = await bench.run(await bench.plan(dns));
    const [step] = before.plan.steps;
    const [own] = dns.steps;
    const body = step?.recovery?.body as JsonObject | undefined;
    if (own !== undefined && body !== undefined)
      await sendRaw(bench.mock, { ...own.raw(bench.mock), body });
    const code = await codeOf(bench.recovery(receipt.planRef));
    findings.expect(code === "conflict", `undo_of_undone_${code}`, "by hand");
  }

  // One step can be undone and one cannot. Half a way back must not look like a way back.
  {
    const bench = new RecoveryBench({}, make);
    const receipt = await bench.run(await bench.plan(MIXED));
    const code = await codeOf(bench.recovery(receipt.planRef));
    findings.expect(receipt.status === "succeeded", `mixed_${receipt.status}`, "mixed plan");
    findings.expect(code === "conflict", `half_undone_${code}`, "mixed plan");
  }

  // After a recovery the plan is closed and its resources are free.
  {
    const bench = new RecoveryBench({}, make);
    const queue = drill("drill.queue");
    bench.mock.fault({ fault: { kind: "conflict" }, operation: queue.steps[1]?.operation ?? "" });
    const stopped = await bench.run(await bench.plan(queue));
    await bench.run(await bench.recovery(stopped.planRef));
    const { status } = bench.start().executor.receipt(bench.context(), stopped.planRef);
    const isClosed = stopped.status === "recovery_required" && status === "failed";
    findings.expect(isClosed, `after_recovery_${status}`, "closed");
    const again = await bench.run(await bench.plan(queue)).catch(() => null);
    findings.expect(again?.status === "succeeded", "resource_still_locked", "closed");
  }
  return findings.found;
}

/** Trouble during the recovery itself, at its first step. */
export async function recoveryTroubleFindings(build?: BuildExecutor): Promise<{
  readonly findings: readonly Finding[];
  readonly recovered: number;
  readonly manual: number;
  readonly runs: number;
}> {
  const findings = new Findings();
  let recovered = 0;
  let manual = 0;
  let runs = 0;
  const undoes: Readonly<Record<string, string>> = {
    "drill.release": "workers.deployments.create",
    "drill.storage": "r2.buckets.delete",
    "drill.queue": "queues.update",
    "drill.dns": "dns.records.patch",
    "drill.setting": "zones.settings.patch",
  };
  for (const one of DRILLS) {
    for (const fault of [
      { kind: "commit_then_timeout" },
      { kind: "commit_then_error", status: 500 },
      { kind: "truncated_body" },
      { kind: "connection_reset" },
      { kind: "stalled" },
      { kind: "conflict" },
    ] as const satisfies readonly Fault[]) {
      const at = `${one.kind.kind}: ${fault.kind}`;
      const bench = new RecoveryBench({}, build);
      const receipt = await bench.run(await bench.plan(one));
      const plan = await bench.recovery(receipt.planRef);
      const prior = truthOf(bench.mock);
      bench.mock.fault({ fault, operation: undoes[one.kind.kind] ?? "" });
      const before = bench.sent.length;
      let undone = await bench.run(plan);
      if (undone.status === "unknown") {
        await bench.mock.clock.sleep(360_000);
        undone = await bench.reconcile(plan.ref);
      }
      const ambiguous = fault.kind === "connection_reset" || fault.kind === "stalled";
      if (ambiguous) {
        findings.expect(
          undone.status === "unknown",
          "uncertain_recovery_settled_without_evidence",
          at,
        );
        const next = await bench.recovery(receipt.planRef);
        const refused = await codeOf(bench.run(next));
        findings.expect(refused === "conflict", "uncertain_recovery_retried", at);
        findings.expect(bench.sent.length === before + 1, "sent_twice", at);
        findings.expect(truthOf(bench.mock) === prior, "ambiguous_recovery_changed_state", at);
        runs += 1;
        if (undone.status === "unknown" && refused === "conflict") manual += 1;
        continue;
      }
      if (undone.status !== "succeeded") {
        // The first attempt changed nothing. A new plan, with its own approval, finishes it.
        const next = await bench.recovery(receipt.planRef);
        undone = await bench.run(next);
      }
      const reference = await referenceTruth(one, one.steps.length, { inertOnly: true });
      const isBack = undone.status === "succeeded" && truthOf(bench.mock) === reference;
      findings.expect(isBack, `recovery_ended_as_${undone.status}`, at);
      const isTwice = bench.sent.length - before > plan.plan.steps.length + 1;
      findings.expect(!isTwice, "sent_twice", at);
      runs += 1;
      if (isBack) recovered += 1;
    }
  }
  return { findings: findings.found, recovered, manual, runs };
}
