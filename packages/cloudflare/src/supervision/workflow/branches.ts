import type { Sha256 } from "@generatedart/contracts";
import type { Context } from "../../core/contracts/index.ts";
import type { Patch, PlanInput } from "./records.ts";
import type { BranchPort } from "./workflow.ts";

/** The part of `Orchestrator` from `@generatedart/orchestrator` (#16) that is used here. */
export interface LeaseSource {
  acquire(taskId: string, principalId: string): Promise<{ readonly taskId: string }>;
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
export function orchestratorBranches(
  source: LeaseSource,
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
        await source.acquire(taskId, principal);
      } catch (error) {
        if (conflicts.includes((error as { code?: string }).code ?? "")) return null;
        throw error;
      }
      return { leaseRef: taskId };
    },
    /** Null until the writer has submitted, and again when the submission is stale or rejected. */
    read(_, leaseRef): Promise<Patch | null> {
      const found = source.submission(leaseRef);
      if (!found) return Promise.resolve(null);
      const { digest: patchDigest, baseRevision, files } = found;
      return Promise.resolve({
        ...{ repository: options.repository, baseRevision, patchDigest, files },
      });
    },
  };
}
