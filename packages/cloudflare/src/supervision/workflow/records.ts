import { type Sha256, structuredDigest } from "@generatedart/contracts";
import {
  compileSchema,
  type Environment,
  type ResourceRef,
  RESOURCE_REF_SCHEMA,
  type Risk,
} from "../../core/contracts/index.ts";
import {
  count,
  digest,
  instant,
  list,
  object,
  oneOf,
  orNull,
  text,
} from "../../mcp/registry/catalogue/build.ts";

/** A private receipt that somebody already collected. It is named here, not copied. */
export interface Evidence {
  readonly digest: Sha256;
  readonly observedAt: string;
  /** From then on it says nothing about the present. */
  readonly expiresAt: string;
}

export interface IncidentInput {
  /** Equal for two sightings of the same trouble. Made by whoever detects incidents. */
  readonly fingerprint: Sha256;
  readonly kind: string;
  readonly severity: "low" | "medium" | "high" | "critical";
  readonly resource: ResourceRef;
  readonly evidence: readonly Evidence[];
  /** The number of an issue that is already about this. It is kept and never replaced. */
  readonly existingIssue: number | null;
}

export interface Hypothesis {
  readonly id: string;
  readonly statement: string;
  readonly supports: readonly Sha256[];
  readonly contradicts: readonly Sha256[];
  /** What would tell this one from the others. */
  readonly test: string;
}
export interface Diagnosis {
  /** At least two, so that the first idea is not the only one looked at. */
  readonly hypotheses: readonly Hypothesis[];
  /** Null if the evidence does not decide. Then a person has to. */
  readonly leading: string | null;
}

export interface Step {
  readonly operationId: string;
  readonly target: ResourceRef;
}
export interface PlanInput {
  readonly summary: string;
  readonly risk: Risk;
  /**
   * A plan of the change planner, by its name, which follows from its digest. Then `steps` and
   * `recovery` are left empty, and the workflow fills them in from there. Null for a simulation
   * of bare steps.
   */
  readonly cloudPlan: string | null;
  readonly steps: readonly Step[];
  /** Undoes the steps, last one first. One for each step, unless there is a cloud plan. */
  readonly recovery: readonly Step[];
  readonly requiredChecks: readonly string[];
  readonly postchecks: readonly string[];
  readonly repository: string;
  /** Paths the patch may change. */
  readonly files: readonly string[];
}

export interface Check {
  readonly name: string;
  readonly status: "passed" | "failed" | "skipped" | "unknown";
}
export interface Review {
  readonly verdict: "approve" | "reject";
  /** The exact change that was looked at. */
  readonly changeDigest: Sha256;
  readonly checks: readonly Check[];
}

/** Receipts that one incident can hold. */
export const MAX_EVIDENCE = 50;

const name = { type: "string", maxLength: 60, pattern: "^[a-z][a-z0-9_.-]{0,59}$" };
const step = object({ operationId: name, target: RESOURCE_REF_SCHEMA });
const filled = (items: object, minItems: number, maxItems: number) => ({
  ...list(items, maxItems),
  minItems,
});

export const checkIncident = compileSchema<IncidentInput>(
  object({
    fingerprint: digest,
    kind: name,
    severity: oneOf("low", "medium", "high", "critical"),
    resource: RESOURCE_REF_SCHEMA,
    evidence: filled(object({ digest, observedAt: instant, expiresAt: instant }), 1, MAX_EVIDENCE),
    existingIssue: orNull({ ...count, minimum: 1 }),
  }),
);
export const checkDiagnosis = compileSchema<Diagnosis>(
  object({
    hypotheses: filled(
      object({
        id: name,
        statement: text(500),
        supports: list(digest, 50),
        contradicts: list(digest, 50),
        test: text(300),
      }),
      2,
      10,
    ),
    leading: orNull(name),
  }),
);
export const checkPlan = compileSchema<PlanInput>(
  object({
    summary: text(500),
    risk: oneOf("DEV_WRITE", "HIGH", "DESTRUCTIVE"),
    cloudPlan: orNull({ type: "string", pattern: "^pln_[0-9a-f]{32}$" }),
    steps: list(step, 20),
    recovery: list(step, 20),
    requiredChecks: filled(name, 1, 20),
    postchecks: filled(name, 1, 20),
    repository: { ...text(100), pattern: "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$" },
    files: filled({ ...text(300), pattern: "^[A-Za-z0-9_][A-Za-z0-9_./-]*$" }, 1, 100),
  }),
);
export const checkReview = compileSchema<Review>(
  object({
    verdict: oneOf("approve", "reject"),
    changeDigest: digest,
    checks: list(object({ name, status: oneOf("passed", "failed", "skipped", "unknown") }), 50),
  }),
);

/** What a branch holds at one moment. */
export interface Patch {
  readonly repository: string;
  readonly baseRevision: string;
  /** The digest the orchestrator (#16) computes over the base and the binary diff. */
  readonly patchDigest: Sha256;
  readonly files: readonly string[];
}

export const planDigestOf = (incidentId: string, environment: Environment, plan: PlanInput) =>
  structuredDigest("cloudflare/remediation-plan/v1", { incidentId, environment, plan });

/** Plan and patch together. Reviewers judge it and owners approve it, so both see one thing. */
export const changeDigestOf = (planDigest: Sha256, patch: Patch) =>
  structuredDigest("cloudflare/remediation-change/v1", {
    planDigest,
    patch: { ...patch, files: [...patch.files].sort() },
  });
