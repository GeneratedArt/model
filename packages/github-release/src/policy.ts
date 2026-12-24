export interface ReviewPolicy {
  name: string;
  approvals: number;
  /** Size of the curator panel the policy assumes, or null when it does not say. */
  panel: number | null;
}

/** One requested review, as #28 describes it. */
export const IMPLEMENTED_POLICY: ReviewPolicy = {
  name: "implemented-1-approval",
  approvals: 1,
  panel: null,
};

/** The documented goal, as #28 describes it. */
export const DOCUMENTED_POLICY: ReviewPolicy = {
  name: "documented-2-of-5",
  approvals: 2,
  panel: 5,
};

export const VALIDATION_WORKFLOW = "validate-bundle";

/**
 * Names under which a job may validate a bundle. Another job of the same workflow, such as an upload, does not validate anything.
 */
export const VALIDATION_JOBS: readonly string[] = ["validate-bundle", "validate"];
