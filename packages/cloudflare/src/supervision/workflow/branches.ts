import type { EvidenceRecord, Sha256 } from "@generatedart/contracts";
import { ConnectorError, type Context } from "../../core/contracts/index.ts";
import type { Patch, PlanInput } from "./records.ts";
import type { BranchPort } from "./workflow.ts";

interface Held {
  readonly taskId: string;
  readonly epoch: number;
  readonly principalId: string;
}
const refOf = ({ taskId, epoch }: Held) => `${taskId}@${epoch}`;
const taskOf = (leaseRef: string) => leaseRef.slice(0, leaseRef.lastIndexOf("@"));

/** The part of `Orchestrator` from `@generatedart/orchestrator` (#16) that is used here. */
export interface LeaseSource<L extends Held = Held> {
  acquire(taskId: string, principalId: string): Promise<L>;
  liveLeases(): readonly L[];
  release(lease: L): Promise<unknown>;
  /** Its receipts say which lease a patch came from. A submission does not. */
  exportRecords(): readonly EvidenceRecord[];
  submission(taskId: string): {
    readonly digest: Sha256;
    readonly baseRevision: string;
    readonly files: readonly string[];
  } | null;
}

/**
 * Branches from the orchestrator. Somebody with that authority must have added a task for these
 * files before. This only takes its lease, so a cloud grant never becomes a repository grant.
 */
export function orchestratorBranches<L extends Held>(
  source: LeaseSource<L>,
  options: {
    readonly repository: string;
    readonly taskFor: (scope: Pick<PlanInput, "repository" | "files">) => string | null;
    /** Who the principal is over there. Null if it is nobody. */
    readonly principalFor: (context: Context) => string | null;
  },
): BranchPort {
  const conflicts = ["not_ready", "scope_conflict"];
  return {
    async take(context, scope) {
      const taskId = scope.repository === options.repository ? options.taskFor(scope) : null;
      const principal = options.principalFor(context);
      if (taskId === null || principal === null) return null;
      try {
        return { leaseRef: refOf(await source.acquire(taskId, principal)) };
      } catch (error) {
        if (conflicts.includes((error as { code?: string }).code ?? "")) return null;
        throw error;
      }
    },
    /** Ends exactly that lease, and only for its holder. A submission stays with its review. */
    async release(context, leaseRef) {
      const lease = source.liveLeases().find((one) => refOf(one) === leaseRef);
      if (!lease) return;
      if (lease.principalId !== options.principalFor(context))
        throw new ConnectorError("conflict", "somebody else holds the branch");
      await source.release(lease);
    },
    /**
     * Null until this very lease has submitted, and again when that is stale or rejected. What a
     * later holder of the task submits is theirs, even if it is the same patch.
     */
    read(_, leaseRef): Promise<Patch | null> {
      const found = source.submission(taskOf(leaseRef));
      if (!found) return Promise.resolve(null);
      const { digest: patchDigest, baseRevision, files } = found;
      const epochs = source
        .exportRecords()
        .filter((one) => one.schema === "Receipt")
        .filter((one) => one.task?.id === taskOf(leaseRef) && one.patchDigest === patchDigest)
        .map((one) => one.leaseEpoch ?? 0);
      if (`${taskOf(leaseRef)}@${Math.max(...epochs)}` !== leaseRef) return Promise.resolve(null);
      return Promise.resolve({
        ...{ repository: options.repository, baseRevision, patchDigest, files },
      });
    },
  };
}
