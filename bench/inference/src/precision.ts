import { canonicalize, sha256, type Sha256 } from "@generatedart/contracts";
import {
  cellId,
  planMatrix,
  QUANTIZATIONS,
  type Candidate,
  type Cell,
  type HostCapability,
} from "./matrix.ts";
import { MEASURED, runCell, type CellResult, type RunOptions } from "./run.ts";

type Complete = Extract<CellResult, { status: "complete" }>;
type Precision = Cell["quantization"];

export interface PrecisionStudy {
  readonly version: 1;
  readonly candidate: Candidate;
  readonly condition: Omit<Cell, "quantization">;
  readonly host: HostCapability;
  readonly machine: string;
  readonly runtimeVersion: string;
  readonly tokenizer: string;
  readonly bytesPerToken: number;
  readonly approval: Sha256;
  readonly deviceProfile: Sha256;
  readonly tokenizerDigest: Sha256;
  readonly workloadDigest: Sha256;
  readonly scorerDigest: Sha256;
  readonly seed: number;
  readonly repeat: number;
  readonly maxOutputTokens: number;
  readonly deadlineMs: number;
  readonly memoryFloorBytes: number;
  readonly maxLostTasks: number;
}

export interface PrecisionPorts {
  readonly evidenceClass: RunOptions["evidenceClass"];
  readonly memory: RunOptions["memory"];
  readonly open: RunOptions["open"];
  readonly workload?: RunOptions["workload"];
  readonly clock?: RunOptions["clock"];
  readonly signal?: AbortSignal;
  /** Authenticates the exact recipe, executable, reviewed workload and grants from a trusted host. */
  authorize(studyDigest: Sha256, arm: Precision): boolean;
  /** Independently checks artifact receipts, correctness and any critical task regressions. */
  verified(studyDigest: Sha256, reference: Complete, candidate: Complete): boolean;
}

const isDigest = (value: string) => /^sha256:[a-f0-9]{64}$/u.test(value);
const positive = (value: number) => Number.isSafeInteger(value) && value > 0;
const peak = (run: Complete): number | null => {
  const memory = run.summary.memory;
  if (memory === null) return null;
  return memory.kind === "discrete" ? memory.peakVramBytes : memory.peakUsedBytes;
};

function matches(
  run: CellResult | undefined,
  evidenceClass: RunOptions["evidenceClass"],
): run is Complete {
  return (
    run?.status === "complete" &&
    run.closed &&
    run.rows.length === MEASURED &&
    run.summary.accepted.hits > 0 &&
    run.declaredModel !== null &&
    run.summary.latencyMs.p95 !== null &&
    peak(run) !== null &&
    run.evidenceClass === evidenceClass
  );
}

/** One warm, matched trial. Alternate the order across repeats and pass a fresh fixed seed for each repeat. */
export async function runPrecisionStudy(input: PrecisionStudy, ports: PrecisionPorts) {
  const study = structuredClone(input);
  const studyDigest = sha256(canonicalize(study));
  const order = study.repeat % 2 === 0 ? QUANTIZATIONS : QUANTIZATIONS.toReversed();
  const valid =
    (study.version as unknown) === 1 &&
    study.condition.phase === "warm" &&
    study.condition.candidate === study.candidate.id &&
    study.machine.trim() !== "" &&
    study.runtimeVersion.trim() !== "" &&
    study.tokenizer.trim() !== "" &&
    Number.isFinite(study.bytesPerToken) &&
    study.bytesPerToken > 0 &&
    study.bytesPerToken <= 16 &&
    [
      study.approval,
      study.deviceProfile,
      study.tokenizerDigest,
      study.workloadDigest,
      study.scorerDigest,
    ].every(isDigest) &&
    Number.isSafeInteger(study.seed) &&
    study.seed >= 0 &&
    Number.isSafeInteger(study.repeat) &&
    study.repeat >= 0 &&
    positive(study.maxOutputTokens) &&
    study.maxOutputTokens < study.condition.contextTokens &&
    positive(study.deadlineMs) &&
    study.deadlineMs <= 2_147_483_647 &&
    positive(study.memoryFloorBytes) &&
    Number.isSafeInteger(study.maxLostTasks) &&
    study.maxLostTasks >= 0 &&
    study.maxLostTasks < MEASURED;
  const planned = valid ? planMatrix([study.candidate], study.host) : [];
  const rows: { arm: Precision; result: CellResult | null; blocked: readonly string[] }[] = [];
  let unsafeTeardown = false;
  const { signal, workload } = ports;
  const authorized = (arm: Precision) => {
    try {
      return (ports.authorize(studyDigest, arm) as unknown) === true;
    } catch {
      return false;
    }
  };

  for (const arm of order) {
    const id = cellId({ ...study.condition, quantization: arm });
    const selection = planned.find(({ cell }) => cellId(cell) === id);
    const reason = !valid
      ? "invalid_study"
      : signal?.aborted === true
        ? "cancelled"
        : unsafeTeardown
          ? "teardown_unconfirmed"
          : selection === undefined
            ? "cell_unsupported"
            : null;
    if (reason !== null || selection === undefined) {
      rows.push({ arm, result: null, blocked: [reason ?? "cell_unsupported"] });
      continue;
    }
    if (selection.blocked.length || selection.pinned === null || !authorized(arm)) {
      rows.push({
        arm,
        result: null,
        blocked: selection.blocked.length ? selection.blocked : ["arm_not_authorized"],
      });
      continue;
    }

    const result = await runCell(selection, {
      machine: study.machine,
      evidenceClass: ports.evidenceClass,
      memory: ports.memory,
      memoryFloorBytes: study.memoryFloorBytes,
      deadlineMs: study.deadlineMs,
      maxOutputTokens: study.maxOutputTokens,
      expectedTokenizer: study.tokenizer,
      matchedPromptKey: study.workloadDigest,
      seed: study.seed,
      ...(ports.evidenceClass === "synthetic" && ports.clock !== undefined
        ? { clock: ports.clock }
        : {}),
      ...(signal === undefined ? {} : { signal }),
      ...(workload === undefined ? {} : { workload }),
      open: async (cell) => {
        if (!authorized(arm)) throw new Error("arm_not_authorized");
        const session = await ports.open(cell);
        if (
          session.runtimeVersion !== study.runtimeVersion ||
          session.bytesPerToken !== study.bytesPerToken
        ) {
          await session.close();
          throw new Error("runtime_profile_changed");
        }
        return session;
      },
    });
    unsafeTeardown = result.status !== "blocked" && !result.closed;
    rows.push({ arm, result, blocked: [] });
  }

  const reference = rows.find(({ arm }) => arm === "reference")?.result ?? undefined;
  const comparisons = rows.flatMap(({ arm, result }) => {
    if (
      arm === "reference" ||
      !matches(reference, ports.evidenceClass) ||
      result === null ||
      !matches(result, ports.evidenceClass) ||
      reference.summary.memory?.kind !== result.summary.memory?.kind
    )
      return [];
    const regressions = reference.rows.filter(
      ({ index, accepted }) =>
        accepted && result.rows.find((row) => row.index === index)?.accepted !== true,
    ).length;
    let verified = false;
    if (ports.evidenceClass === "observed") {
      try {
        verified = (ports.verified(studyDigest, reference, result) as unknown) === true;
      } catch {
        // A missing independent receipt cannot turn a measured arm into a recommendation.
      }
    }
    const referenceBytes = peak(reference);
    const candidateBytes = peak(result);
    const referenceP95 = reference.summary.latencyMs.p95;
    const candidateP95 = result.summary.latencyMs.p95;
    return [
      {
        arm,
        regressions,
        acceptedDelta: result.summary.accepted.hits - reference.summary.accepted.hits,
        memoryDeltaBytes:
          referenceBytes === null || candidateBytes === null
            ? null
            : candidateBytes - referenceBytes,
        latencyP95DeltaMs:
          referenceP95 === null || candidateP95 === null ? null : candidateP95 - referenceP95,
        verified,
      },
    ];
  });
  const retained = comparisons.find(
    (row) =>
      row.verified &&
      row.regressions <= study.maxLostTasks &&
      row.memoryDeltaBytes !== null &&
      row.memoryDeltaBytes < 0 &&
      row.latencyP95DeltaMs !== null &&
      row.latencyP95DeltaMs <= 0,
  );
  return {
    studyDigest,
    evidenceClass: ports.evidenceClass,
    rows,
    comparisons,
    recommendation: retained?.arm ?? null,
  };
}
