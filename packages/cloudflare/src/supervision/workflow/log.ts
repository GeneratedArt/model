import { type Sha256, structuredDigest } from "@generatedart/contracts";
import { ConnectorError } from "../../core/contracts/index.ts";
import type { Diagnosis, IncidentInput, Patch, PlanInput, Review } from "./records.ts";

export type StepResult = "done" | "failed" | "unknown";
export type End = "resolved" | "recovered" | "needs_person";

/** What happened, one kind for each thing. Together they are the whole state. */
export type Happened =
  | { readonly kind: "opened"; readonly incident: IncidentInput; readonly follows: string | null }
  | { readonly kind: "seen_again"; readonly existingIssue: number | null }
  | { readonly kind: "diagnosed"; readonly diagnosis: Diagnosis }
  | { readonly kind: "planned"; readonly plan: PlanInput; readonly planDigest: Sha256 }
  | { readonly kind: "branch_taken"; readonly leaseRef: string }
  | { readonly kind: "submitted"; readonly patch: Patch; readonly changeDigest: Sha256 }
  | { readonly kind: "reviewed"; readonly review: Review }
  | {
      readonly kind: "execution_started";
      readonly attemptRef: string;
      readonly approvalRef: string;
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
  | { readonly kind: "ended"; readonly end: End; readonly reason: string };

/** Private: it holds the hypotheses and plans as they were written. */
export interface WorkflowEvent {
  readonly sequence: number;
  readonly projectKey: string;
  readonly incidentId: string;
  readonly at: string;
  readonly principalId: string;
  readonly happened: Happened;
  readonly previous: Sha256 | null;
  readonly digest: Sha256;
}

/** Resolves once the event is durable. If it throws, the step has not happened. */
export interface EventLog {
  append(event: WorkflowEvent): Promise<void>;
}

export function sealEvent(event: Omit<WorkflowEvent, "digest">): WorkflowEvent {
  return { ...event, digest: structuredDigest("cloudflare/workflow-event/v1", event) };
}

/** Fails if an event is missing, changed, repeated or of another project. */
export function checkChain(events: readonly WorkflowEvent[], projectKey: string): void {
  let previous: Sha256 | null = null;
  events.forEach((event, index) => {
    const { digest, ...rest } = event;
    if (
      event.sequence !== index ||
      event.previous !== previous ||
      event.projectKey !== projectKey ||
      sealEvent(rest).digest !== digest
    ) {
      throw new ConnectorError("conflict", "the event log is not intact");
    }
    previous = digest;
  });
}
