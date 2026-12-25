import {
  ConnectorError,
  type Context,
  fail,
  type Provenance,
  succeed,
} from "../../core/contracts/index.ts";
import type { Adapter } from "../../mcp/registry/index.ts";
import {
  type ItemView,
  evidenceRefOf,
  planRefOf,
  proposalRefOf,
  type Workflow,
} from "./workflow.ts";

/**
 * The two steps of the workflow that an agent takes through the connector. References are
 * looked up in the caller's own project, and the workflow checks roles and approvals again.
 * There is no tool for a review, an approval or a stop, because an agent must not answer for
 * a person.
 */
export function workflowAdapters(
  workflow: Workflow,
  now: () => number,
  /** When the approval behind a reference ends. The gate still has to accept it. */
  approvalEnd: (approvalRef: string) => string | null,
): Readonly<Record<string, Adapter>> {
  const find = (context: Context, planRef: unknown): ItemView | undefined =>
    workflow
      .list(context)
      .findLast(({ planDigest }) => planDigest !== null && planRefOf(planDigest) === planRef);
  const provenance = (tool: string, complete: boolean): Provenance => ({
    ...{ operationId: `tool.${tool}`, operationVersion: 1, manifestDigest: null },
    ...{ evidenceClass: "synthetic", observedAt: new Date(now()).toISOString() },
    coverage: { complete, items: null, pages: null, missing: complete ? [] : ["result"] },
    ...{ requests: 0, providerRequestId: null },
  });
  const adapter =
    (
      tool: string,
      run: (
        context: Context,
        id: string,
        input: Readonly<Record<string, unknown>>,
        signal: AbortSignal,
      ) => Promise<Readonly<Record<string, unknown>>>,
    ): Adapter =>
    async ({ context, input }, signal) => {
      try {
        const item = find(context, input["planRef"]);
        if (!item) throw new ConnectorError("not_found", "no such plan");
        return succeed(await run(context, item.id, input, signal), provenance(tool, true));
      } catch (error) {
        return fail(error, provenance(tool, false));
      }
    };
  return {
    submit_change_for_review: adapter(
      "submit_change_for_review",
      async (context, id, { evidenceRefs }) => {
        const known = workflow.evidence(context, id).map(evidenceRefOf);
        if (!(evidenceRefs as string[]).every((ref) => known.includes(ref)))
          throw new ConnectorError("invalid_request", "the incident does not have this evidence");
        const { state, changeDigest } = await workflow.submit(context, id);
        if (changeDigest === null) throw new ConnectorError("conflict", "nothing was submitted");
        return { proposalRef: proposalRefOf(changeDigest), state };
      },
    ),
    execute_remediation: adapter(
      "execute_remediation",
      async (context, id, { approvalRef }, signal) => {
        const expiresAt = approvalEnd(approvalRef as string);
        if (expiresAt === null) throw new ConnectorError("approval_invalid", "no such approval");
        const approval = { approvalRef: approvalRef as string, expiresAt };
        const { state, reason, attemptRef } = await workflow.execute(context, id, approval, signal);
        if (state === "resolved") return { attemptRef, state: "succeeded" };
        if (state === "recovered") return { attemptRef, state };
        // Only this end proves that nothing is in place. After any other one something may be, and
        // a person has to look. A reason that is new here counts as doubt too.
        if (state === "needs_person" && reason === "nothing_in_place")
          return { attemptRef, state: "failed" };
        const isEnd = state === "needs_person" && reason !== null;
        throw new ConnectorError("mutation_uncertain", isEnd ? reason : state);
      },
    ),
  };
}
