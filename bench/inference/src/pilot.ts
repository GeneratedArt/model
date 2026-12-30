import type { Sha256 } from "@generatedart/contracts";
import {
  type Candidate,
  type Cell,
  type HostCapability,
  type PlannedCell,
  type Quantization,
  cellId,
  planMatrix,
} from "./matrix.ts";
import { runCell } from "./run.ts";
import { syntheticOptions, syntheticSession } from "./synthetic.ts";

const isSha256 = (value: string | undefined) =>
  typeof value === "string" && value.length === 71 && /^sha256:[a-f0-9]{64}$/u.test(value);

/** All fields come from an injected, reviewed synthetic host fixture, separate from selection. */
export interface FixturePilotProfile {
  readonly candidate: Candidate;
  readonly host: HostCapability;
  readonly cell: Cell;
  readonly runtimeVersion: string;
  readonly tokenizerDigest: Sha256;
  readonly licenseEvidenceDigest: Sha256;
  readonly deviceProfileDigest: Sha256;
  readonly approvedPrecision: Quantization;
}

type Preflight =
  | { readonly status: "blocked"; readonly reasons: readonly string[] }
  | {
      readonly status: "planned";
      readonly planned: PlannedCell & { readonly pinned: NonNullable<PlannedCell["pinned"]> };
      readonly evidenceClass: "synthetic";
    };

/** Plans one exact fixture cell. It does not open a session or qualify a runtime. */
export function planFixturePilot(selection: Cell, trusted: FixturePilotProfile | null): Preflight {
  if (trusted === null) return { status: "blocked", reasons: ["profile_missing"] };
  if (
    cellId(trusted.cell) !== cellId(selection) ||
    selection.quantization !== trusted.approvedPrecision ||
    selection.contextTokens !== 4096 ||
    selection.concurrency !== 1 ||
    selection.phase !== "warm"
  ) {
    return { status: "blocked", reasons: ["cell_not_authorized"] };
  }
  if (
    !trusted.runtimeVersion.trim() ||
    !trusted.candidate.revision?.trim() ||
    !trusted.candidate.license?.trim() ||
    !isSha256(trusted.tokenizerDigest) ||
    !isSha256(trusted.licenseEvidenceDigest) ||
    !isSha256(trusted.deviceProfileDigest)
  ) {
    return { status: "blocked", reasons: ["manifest_incomplete"] };
  }
  const exact = planMatrix([trusted.candidate], trusted.host).filter(
    ({ cell }) => cellId(cell) === cellId(selection),
  );
  const [planned] = exact;
  if (exact.length !== 1 || planned === undefined) {
    return { status: "blocked", reasons: ["cell_not_supported"] };
  }
  if (planned.blocked.length > 0) return { status: "blocked", reasons: planned.blocked };
  const pinned = planned.pinned;
  if (pinned === null || !isSha256(pinned.weightsDigest)) {
    return { status: "blocked", reasons: ["weights_not_approved"] };
  }
  return { status: "planned", planned: { ...planned, pinned }, evidenceClass: "synthetic" };
}

/** Uses the existing scripted harness, irrespective of what runtime the cell names. */
export async function runFixturePilot(selection: Cell, trusted: FixturePilotProfile | null) {
  const preflight = planFixturePilot(selection, trusted);
  if (preflight.status === "blocked") return preflight;
  const timing = { firstTokenMs: 400, outputTokens: 21, msPerToken: 20 };
  const options = syntheticOptions(timing);
  const { planned } = preflight;
  return options.clock.drive(
    runCell(planned, {
      ...options,
      seed: 1,
      open: async (cell) =>
        syntheticSession(cell, options.clock, timing, undefined, planned.pinned),
    }),
  );
}
