import type { Task } from "@generatedart/contracts";
import { OrchestratorError } from "./errors.ts";
import type { Lease, Orchestrator, Principal, WorkResult } from "./orchestrator.ts";

/** Everything a worker is given. It carries no credentials and no handle to other tasks. */
export interface Job {
  readonly task: Task;
  readonly attempt: number;
  readonly leaseEpoch: number;
  readonly worktree: string;
  readonly baseRevision: string;
  /** Aborts when the lease ends for any reason. Work done after that is discarded. */
  readonly signal: AbortSignal;
}

export type Worker = (job: Job) => Promise<WorkResult>;

export interface DispatchOptions {
  readonly principals: readonly Principal[];
  /** One implementation per profile. A task whose profile has none is left pending. */
  readonly workers: Readonly<Record<string, Worker>>;
  /** Exact subject revisions for work that was planned against a specific branch head. */
  readonly pinnedBases?: ReadonlyMap<string, string>;
  readonly heartbeatMs: number;
  /** Calls back repeatedly until stopped. Replaceable, so tests need no real time. */
  readonly every?: (ms: number, callback: () => void) => () => void;
  readonly signal?: AbortSignal;
}

export interface DispatchReport {
  /** Lease outcomes in the order they ended. */
  readonly ended: readonly { readonly taskId: string; readonly outcome: string }[];
  /** Tasks that policy refused to start, continue or accept. They stay pending. */
  readonly denied: readonly string[];
}

/** Runs ready work until none can start. Tasks with overlapping scopes take turns. */
export async function dispatch(
  orchestrator: Orchestrator,
  options: DispatchOptions,
): Promise<DispatchReport> {
  const busy = new Set<string>();
  const running = new Set<Promise<void>>();
  const ended: { taskId: string; outcome: string }[] = [];
  const failures: unknown[] = [];
  const denied = new Set<string>();
  const pins = new Map(options.pinnedBases);

  const start = async (): Promise<boolean> => {
    if (options.signal?.aborted === true || failures.length > 0) return false;
    try {
      // A lease left by a crash blocks its paths until someone notices that it ran out.
      await orchestrator.expire();
    } catch (error) {
      failures.push(error);
      return false;
    }
    for (const task of orchestrator.ready()) {
      const worker = Object.hasOwn(options.workers, task.profile)
        ? options.workers[task.profile]
        : undefined;
      const principal = options.principals.find(
        (p) => !busy.has(p.id) && p.role === task.role && p.profiles.includes(task.profile),
      );
      if (
        worker === undefined ||
        principal === undefined ||
        denied.has(task.id) ||
        orchestrator.isContended(task)
      ) {
        continue;
      }
      busy.add(principal.id);
      let lease: Lease;
      try {
        lease = await orchestrator.acquire(task.id, principal.id, pins.get(task.id));
      } catch (error) {
        busy.delete(principal.id);
        if (isRefusal(error)) {
          denied.add(task.id);
          continue;
        }
        if (error instanceof OrchestratorError && error.code === "stale_base") {
          denied.add(task.id);
          ended.push({ taskId: task.id, outcome: "stale_base" });
          continue;
        }
        // Another coordinator call may have taken the task or its paths first.
        if (
          error instanceof OrchestratorError &&
          ["scope_conflict", "not_ready", "lease_not_live"].includes(error.code)
        ) {
          continue;
        }
        // Lets running work finish before the error is raised.
        failures.push(error);
        return false;
      }
      // Not tried again in this run, or a policy that refuses only the result would loop.
      const refuse = () => denied.add(task.id);
      const job: Promise<void> = runJob(orchestrator, task, lease, worker, options, refuse)
        .then((outcome) => {
          ended.push({ taskId: task.id, outcome });
        })
        .catch((error: unknown) => {
          failures.push(error);
        })
        .finally(() => {
          busy.delete(principal.id);
          running.delete(job);
        });
      running.add(job);
      return true;
    }
    return false;
  };

  for (;;) {
    while (await start());
    if (running.size === 0) break;
    await Promise.race(running);
  }
  if (failures.length > 0) throw failures[0];
  return { ended, denied: [...denied].sort() };
}

const isRefusal = (error: unknown) =>
  error instanceof OrchestratorError && error.code === "policy_denied";

function every(ms: number, callback: () => void): () => void {
  const timer = setInterval(callback, ms);
  return () => {
    clearInterval(timer);
  };
}

/** Not a value a worker can return. */
const STOPPED = Symbol("stopped");

async function runJob(
  orchestrator: Orchestrator,
  task: Task,
  lease: Lease,
  worker: Worker,
  options: DispatchOptions,
  refuse: () => void,
): Promise<string> {
  const controller = new AbortController();
  const abort = () => {
    controller.abort();
  };
  options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted === true) {
    options.signal.removeEventListener("abort", abort);
    return (await orchestrator.release(lease)).outcome;
  }
  const stop = (options.every ?? every)(options.heartbeatMs, () => {
    try {
      orchestrator.renew(lease);
    } catch (error) {
      if (isRefusal(error)) refuse();
      // Expired, cancelled or reassigned. Any other cause also means the lease is unproven.
      abort();
    }
  });
  const ended = new Promise<typeof STOPPED>((resolve) => {
    controller.signal.addEventListener("abort", () => {
      resolve(STOPPED);
    });
    if (controller.signal.aborted) resolve(STOPPED);
  });
  const { attempt, epoch: leaseEpoch, worktree, baseRevision } = lease;
  try {
    const work = (async () =>
      worker({ task, attempt, leaseEpoch, worktree, baseRevision, signal: controller.signal }))();
    // Does not wait for a worker that ignores its signal.
    const result = await Promise.race([
      work.catch((): WorkResult => ({ outcome: "fail", reasonCode: "worker_crashed", checks: [] })),
      ended,
    ]);
    // An ended lease rejects both calls, which is how a late result is discarded.
    const receipt =
      result === STOPPED
        ? await orchestrator.release(lease)
        : (await orchestrator.submit(lease, result)).receipt;
    return receipt.outcome;
  } catch (error) {
    if (!(error instanceof OrchestratorError)) throw error;
    if (isRefusal(error)) refuse();
    await orchestrator.expire();
    return error.code;
  } finally {
    stop();
    abort();
    options.signal?.removeEventListener("abort", abort);
  }
}
