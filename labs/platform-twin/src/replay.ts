import { canonicalize, structuredDigest } from "../../../packages/contracts/src/index.ts";
import { clientRequest, CONTRACT, createPlatformTwin, SOURCE_CONTEXT } from "./index.ts";

export const CASE_IDS = ["keep", "master", "duplicate", "revocation", "restore"] as const;
type CaseId = (typeof CASE_IDS)[number];
const caseIds = new Set<string>(CASE_IDS);
type Lab = ReturnType<typeof createPlatformTwin>;
interface CaseObservation {
  statuses: number[];
  returned: unknown;
  state: ReturnType<Lab["inspect"]>;
  events: ReturnType<Lab["audit"]>;
}

const EXPECTED_STATUSES: Record<CaseId, readonly number[]> = {
  keep: [201, 404, 200],
  master: [201, 404, 200],
  duplicate: [201, 404, 200],
  revocation: [201, 404, 404],
  restore: [201, 404, 404],
};
const EXPECTED_EVENTS: Record<CaseId, readonly string[]> = {
  keep: ["piece-created"],
  master: ["piece-created", "queued", "completed"],
  duplicate: ["piece-created", "queued", "completed", "duplicate"],
  revocation: ["piece-created", "queued", "completed", "revoked"],
  restore: ["piece-created", "queued", "completed", "revoked", "restored"],
};

/** The oracle never trusts a candidate's own pass/fail labels. */
export function firstViolation(
  id: CaseId,
  { statuses, returned, state, events }: CaseObservation,
): string | null {
  if (canonicalize(statuses) !== canonicalize(EXPECTED_STATUSES[id])) return "response-status";
  const removed = id === "revocation" || id === "restore";
  const hasMaster = id === "master" || id === "duplicate";
  const expectedResponse = removed
    ? { error: "unavailable" }
    : hasMaster
      ? { id: "study", release: 1, object: "synthetic-master-1" }
      : { id: "study", release: 1 };
  if (canonicalize(returned) !== canonicalize(expectedResponse)) return "response-contract";
  const expectedPieces = removed ? [] : [{ id: "study", owner: "artist-a", release: 1 }];
  if (canonicalize(state.pieces) !== canonicalize(expectedPieces)) return "piece-row";
  const expectedMasters = hasMaster ? [{ piece: "study", release: 1 }] : [];
  if (canonicalize(state.masters) !== canonicalize(expectedMasters)) return "master-row";
  const expectedObjects = hasMaster ? [["study/1", "synthetic-master-1"]] : [];
  if (canonicalize(state.objects) !== canonicalize(expectedObjects)) return "object-agreement";
  if (
    canonicalize(events.map(({ event }) => event)) !== canonicalize(EXPECTED_EVENTS[id]) ||
    events.some(
      ({ tick }, index) => !Number.isSafeInteger(tick) || tick < (events[index - 1]?.tick ?? 0),
    )
  )
    return "delivery-trace";
  return null;
}

export async function replayPlatformCase(id: string) {
  if (!caseIds.has(id)) return { status: "refused", reason: "unknown-case" } as const;
  const fixture = id as CaseId;
  const target = createPlatformTwin({ preview: false, retry: true });
  try {
    const created = await target.request("artist-a", clientRequest("study", "PUT"));
    const denied = await target.request("artist-b", clientRequest("study", "GET"));
    if (fixture !== "keep") {
      const delivery = target.enqueue("artist-a", "study") ?? "missing";
      if (fixture === "duplicate") target.retryDuplicate(delivery);
      target.deliver(delivery);
      if (fixture === "duplicate") target.deliver(delivery);
      if (fixture === "restore") {
        const snapshot = target.snapshot();
        target.revoke("artist-a");
        target.restore(snapshot);
      } else if (fixture === "revocation") target.revoke("artist-a");
    }
    const read = await target.request(
      "artist-a",
      clientRequest("study", "GET", undefined, fixture !== "keep"),
    );
    const observation: CaseObservation = {
      statuses: [created.status, denied.status, read.status],
      returned: await read.json(),
      state: target.inspect(),
      events: target.audit(),
    };
    const evidence = {
      schema: "generatedart.platform-replay/v1",
      evidenceClass: "synthetic",
      caseId: fixture,
      contract: CONTRACT,
      sourceContext: SOURCE_CONTEXT,
      changedFixturePaths: [],
      firstViolatedInvariant: firstViolation(fixture, observation),
      traceDigest: structuredDigest("platform-event-trace/v1", observation.events),
      observationDigest: structuredDigest("platform-case-observation/v1", observation),
      remoteParity: "unknown",
    } as const;
    return {
      status: "observed",
      evidence: { ...evidence, digest: structuredDigest("platform-replay/v1", evidence) },
      observation,
    } as const;
  } finally {
    target.close();
  }
}
