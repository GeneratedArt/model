import { sha256 } from "../../../packages/contracts/src/index.ts";
import type { Grant, Purpose, RightsGraph, RightsNode } from "../../rights/src/index.ts";
import type { Replay, GrantRef, Authority } from "../../revocation-replay/src/journal.ts";

export const AT = "2026-03-01T00:00:00.000Z";
const BEGAN = "2026-02-01T00:00:00.000Z";
const DIGEST = sha256("original-synthetic-rights-evidence");

export function grant(subject: string, permits: Purpose[]): Grant {
  return {
    id: `allow-${subject}`,
    subject,
    basis: { type: "artist-statement" },
    recordedBy: "synthetic-author",
    permits,
    prohibits: [],
    evidence: [
      {
        ref: "synthetic-approval",
        digest: DIGEST,
        verification: "verified",
        verifiedAt: BEGAN,
        verifiedBy: "synthetic-independent-verifier",
      },
    ],
    validFrom: BEGAN,
    expiresAt: null,
    attribution: { required: false },
    aiDisclosure: { required: false },
    retention: { daysAfterEnd: null },
  };
}

export function graph(
  nodes: RightsNode[],
  grants: Grant[],
  edges: RightsGraph["edges"] = [],
): RightsGraph {
  return {
    schemaVersion: "rights-graph/1",
    graphId: "original-policy-fixture",
    nodes,
    edges,
    grants,
    events: [],
  };
}

export function fixtureAuthority(predicate: (ref: GrantRef) => boolean, epoch = 1): Authority {
  return (at): Replay => ({
    at,
    head: {
      project: "fixture-project",
      epoch,
      digest: sha256(`fixture-${epoch}`),
      effectiveAt: BEGAN,
    },
    permission: (ref) => (predicate(ref) ? "eligible" : "withdrawn"),
  });
}
