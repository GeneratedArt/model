import { type Sha256, structuredDigest } from "@generatedart/contracts";
import { ConnectorError } from "../../core/contracts/index.ts";
import type { Diagnosis, Evidence, IncidentInput, Patch, PlanInput, Review } from "./records.ts";

export type StepResult = "done" | "failed" | "unknown";
export type End = "resolved" | "recovered" | "needs_person";

/** What happened, one kind for each thing. Together they are the whole state. */
export type Happened =
  | { readonly kind: "opened"; readonly incident: IncidentInput; readonly follows: string | null }
  | {
      readonly kind: "seen_again";
      readonly existingIssue: number | null;
      /** All that counts from now on: what is still valid and what is new. */
      readonly evidence: readonly Evidence[];
    }
  /** Stored before the request, so that a lost answer never leads to a second issue. */
  | { readonly kind: "issue_requested"; readonly draftDigest: Sha256 }
  | { readonly kind: "issue_opened"; readonly issue: number }
  | { readonly kind: "diagnosed"; readonly diagnosis: Diagnosis }
  | {
      readonly kind: "planned";
      readonly plan: PlanInput;
      readonly planDigest: Sha256;
      /** Who asked for the cloud plan and has to carry it out. Null without one. */
      readonly cloudPlanBy: string | null;
    }
  | { readonly kind: "branch_taken"; readonly leaseRef: string }
  | { readonly kind: "submitted"; readonly patch: Patch; readonly changeDigest: Sha256 }
  | { readonly kind: "reviewed"; readonly review: Review }
  | {
      readonly kind: "execution_started";
      readonly attemptRef: string;
      readonly approvalRef: string;
      /** End of the approval. It is needed to ask for it again after a restart. */
      readonly expiresAt: string;
    }
  | { readonly kind: "step_started"; readonly part: "steps" | "recovery"; readonly index: number }
  | {
      readonly kind: "step_ended";
      readonly part: "steps" | "recovery";
      readonly index: number;
      readonly result: StepResult;
    }
  | {
      readonly kind: "checked";
      readonly after: "steps" | "recovery";
      readonly passed: boolean | null;
    }
  /** The planner refused before anything was tried. The state from before the start counts. */
  | { readonly kind: "not_started" }
  /** Nobody had begun the cloud plan, and nobody can any more. It has to be planned again. */
  | { readonly kind: "plan_closed" }
  /** All that was to be sent may be in place, but nobody knows whether it is good. */
  | { readonly kind: "in_doubt"; readonly reason: string }
  /** Part of a cloud plan is in place and should not stay. */
  | { readonly kind: "recovery_needed"; readonly reason: string }
  | { readonly kind: "recovery_planned"; readonly recoveryRef: string }
  | { readonly kind: "ended"; readonly end: End; readonly reason: string };

/** One entry of a hash chain. */
export interface Chained {
  readonly sequence: number;
  readonly projectKey: string;
  readonly at: string;
  readonly principalId: string;
  readonly previous: Sha256 | null;
  /** Whether this comes from fixtures. A log says so itself, wherever it is read. */
  readonly evidenceClass: "synthetic" | "observed";
  readonly digest: Sha256;
}

/** Private: it holds the hypotheses and plans as they were written. */
export interface WorkflowEvent extends Chained {
  readonly incidentId: string;
  readonly happened: Happened;
}

/**
 * Resolves once the event is durable. If it throws, the step has not happened. A store has to
 * refuse an event whose sequence number is taken, so that two processes cannot write one log.
 */
export interface EventLog<E extends Chained = WorkflowEvent> {
  append(event: E): Promise<void>;
}

export const WORKFLOW_LOG = "cloudflare/workflow-event/v1";

/** `domain` keeps the events of one kind of log out of another. */
export function sealEvent<E extends Chained>(
  domain: string,
  event: Omit<E, "digest">,
): Omit<E, "digest"> & { readonly digest: Sha256 } {
  return { ...event, digest: structuredDigest(domain, event) };
}

/** Fails if an event is missing, changed, repeated or of another project or kind. */
export function checkChain(domain: string, events: readonly Chained[], projectKey: string): void {
  let previous: Sha256 | null = null;
  events.forEach((event, index) => {
    const { digest, ...rest } = event;
    if (
      event.sequence !== index ||
      event.previous !== previous ||
      event.projectKey !== projectKey ||
      structuredDigest(domain, rest) !== digest
    ) {
      throw new ConnectorError("conflict", "the event log is not intact");
    }
    previous = digest;
  });
}
