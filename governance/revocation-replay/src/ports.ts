import type { RightsPort } from "../../../packages/ingest-drive/src/rights.ts";
import type { GrantPort } from "../../../packages/memory/src/memory.ts";
import type { Authority, GrantRef } from "./journal.ts";

export type GrantLookup = (subject: string, revision: string, purpose: string) => GrantRef | null;

function eligible(
  source: Authority,
  lookup: GrantLookup,
  subject: string,
  revision: string,
  purpose: string,
  at: string,
): boolean {
  const view = source(at);
  const grant = lookup(subject, revision, purpose);
  return (
    grant !== null &&
    grant.subject === subject &&
    grant.revision === revision &&
    grant.purpose === purpose &&
    view.permission(grant) === "eligible"
  );
}

/** Compose with the current source rights decisions. The journal supplements the rights graph. */
export function driveRights(base: RightsPort, source: Authority, lookup: GrantLookup): RightsPort {
  return {
    decide(request) {
      const current = source(request.at);
      const decision = base.decide(request);
      if (
        request.revision === null ||
        !eligible(source, lookup, request.fileId, request.revision, request.purpose, request.at) ||
        current.head.digest !== source(request.at).head.digest
      ) {
        return { ...decision, outcome: "denied" };
      }
      return decision;
    },
  };
}

/** Engineering purpose names can be mapped to an exact policy purpose at the integration boundary. */
export function memoryGrants(
  base: GrantPort,
  source: Authority,
  lookup: GrantLookup,
  purposeOf: (purpose: string) => string = (purpose) => purpose,
): GrantPort {
  return {
    permits(request) {
      const start = source(request.at);
      return (
        base.permits(request) &&
        eligible(
          source,
          lookup,
          request.sourceId,
          request.sourceDigest,
          purposeOf(request.purpose),
          request.at,
        ) &&
        start.head.digest === source(request.at).head.digest
      );
    },
  };
}
