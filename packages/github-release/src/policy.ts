export interface ReviewPolicy {
  name: string;
  approvals: number;
  /** Size of the curator panel the policy assumes, or null when it does not say. */
  panel: number | null;
}

/** What `protectMainBranch` in the pinned API requests from GitHub. */
export const IMPLEMENTED_POLICY: ReviewPolicy = {
  name: "implemented-1-approval",
  approvals: 1,
  panel: null,
};

/** What `docs/architecture.md` in the pinned product describes. */
export const DOCUMENTED_POLICY: ReviewPolicy = {
  name: "documented-2-of-5",
  approvals: 2,
  panel: 5,
};

export const VALIDATION_WORKFLOW = "validate-bundle";

/**
 * Jobs that validate a bundle: the check name branch protection asks for, and the job name in the
 * pinned template. Another job of the same workflow, such as an upload, does not validate anything.
 */
export const VALIDATION_JOBS: readonly string[] = ["validate-bundle", "validate"];
