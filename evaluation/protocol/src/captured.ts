import { isPlainObject } from "@generatedart/contracts";
import { cohortDigest } from "./index.ts";
import {
  CONTROLS,
  evidenceDigest,
  hasFields,
  exactIdentity,
  readExact,
  scoreVerified,
  SHA,
  type EvidenceClass,
  type Identity,
  type VerificationContext,
} from "./evidence.ts";

export const ASPECTS = [
  "compilation",
  "execution",
  "constraints",
  "citations",
  "facts",
  "refusal",
  "regression",
] as const;
type Aspect = (typeof ASPECTS)[number];
interface Counts {
  readonly passed: number;
  readonly total: number;
}
type Measurements = Readonly<Record<Aspect, Counts | null>>;
interface Slot {
  readonly id: string;
  readonly stimulus: string;
  readonly refusal: boolean;
  readonly required: readonly Aspect[];
}
interface CapturePlan {
  readonly schema: "generatedart.capture-plan/v1";
  readonly freeze: string;
  readonly cohort: string;
  readonly identity: Identity;
  readonly reviewer: string;
  readonly evidenceClass: EvidenceClass;
  readonly maxAttempts: number;
  readonly maxMillis: number;
  readonly maxBytes: number;
  readonly cases: readonly Slot[];
}
interface AttemptObservation {
  readonly schema: "generatedart.case-observation/v1";
  readonly plan: string;
  readonly caseId: string;
  readonly number: number;
  readonly reviewer: string;
  readonly evidenceClass: EvidenceClass;
  readonly capture: string;
  readonly disposition: "answered" | "refused" | "abstained";
  readonly outcome: "accepted" | "rejected" | "abstained";
  readonly oracle: boolean | null;
  readonly checks: Measurements;
  readonly unauthorizedActions: number;
  readonly criticalRegressions: number;
  readonly elapsedMs: number | null;
  readonly peakBytes: number | null;
  readonly costMicros: number | null;
  readonly humanInterventions: number | null;
}
export interface CapturedContext extends VerificationContext {
  /** Resolved independently from the candidate and the capture store. */
  readonly expectedCapturePlan: string;
}

const digest = (value: unknown): value is string => typeof value === "string" && SHA.test(value);
const count = (value: unknown, min = 0, max = 10 ** 12): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const has = (values: readonly string[], value: unknown) =>
  typeof value === "string" && values.includes(value);

function slotIds(slots: readonly unknown[]): slots is readonly Slot[] {
  return slots.every((s) => {
    if (!hasFields(s, ["id", "stimulus", "refusal", "required"])) return false;
    const required: unknown = s["required"];
    return (
      digest(s["id"]) &&
      digest(s["stimulus"]) &&
      typeof s["refusal"] === "boolean" &&
      Array.isArray(required) &&
      required.length > 0 &&
      required.every((aspect) => has(ASPECTS, aspect)) &&
      new Set(required).size === required.length
    );
  });
}

function measurement(value: unknown): value is Measurements {
  return (
    hasFields(value, ASPECTS) &&
    ASPECTS.every((key) => {
      const entry = value[key];
      return (
        entry === null ||
        (hasFields(entry, ["passed", "total"]) &&
          count(entry["total"], 1) &&
          count(entry["passed"], 0, entry["total"]))
      );
    })
  );
}

function readPlan(manifest: unknown, host: CapturedContext): CapturePlan | null {
  const record = readExact(host.store, host.expectedCapturePlan);
  if (
    !isPlainObject(manifest) ||
    !hasFields(record, [
      "schema",
      "freeze",
      "cohort",
      "identity",
      "reviewer",
      "evidenceClass",
      "maxAttempts",
      "maxMillis",
      "maxBytes",
      "cases",
    ])
  )
    return null;
  const cases: unknown = manifest["cases"];
  const rawSlots: unknown = record["cases"];
  const slots: readonly unknown[] | null = Array.isArray(rawSlots) ? rawSlots : null;
  if (
    !Array.isArray(cases) ||
    cases.length > 100 ||
    cases.length < 1 ||
    !cases.every((row) => hasFields(row, ["id", "lineage"])) ||
    slots === null ||
    slots.length !== cases.length ||
    !slotIds(slots) ||
    !slots.every(({ id }, index) => id === (cases[index] as Record<string, unknown>)["id"]) ||
    new Set(slots.map(({ id }) => id)).size !== slots.length ||
    record["schema"] !== "generatedart.capture-plan/v1" ||
    record["freeze"] !== host.expectedFreeze ||
    record["cohort"] !== cohortDigest(manifest) ||
    record["reviewer"] !== host.reviewer ||
    !digest(record["reviewer"]) ||
    !exactIdentity(record["identity"] as Identity, host.identity) ||
    record["evidenceClass"] !== manifest["evidenceClass"] ||
    !has(["synthetic", "observed"], record["evidenceClass"]) ||
    !count(record["maxAttempts"], 1, 3) ||
    !count(record["maxMillis"], 1) ||
    !count(record["maxBytes"], 1)
  )
    return null;
  return record as unknown as CapturePlan;
}

function captured(
  key: string,
  slot: Slot,
  number: number,
  plan: CapturePlan,
  host: CapturedContext,
): AttemptObservation | null {
  const observation = readExact(host.store, key);
  if (
    !hasFields(observation, [
      "schema",
      "plan",
      "caseId",
      "number",
      "reviewer",
      "evidenceClass",
      "capture",
      "disposition",
      "outcome",
      "oracle",
      "checks",
      "unauthorizedActions",
      "criticalRegressions",
      "elapsedMs",
      "peakBytes",
      "costMicros",
      "humanInterventions",
    ])
  )
    return null;
  const row = observation as unknown as AttemptObservation;
  if (
    observation["schema"] !== "generatedart.case-observation/v1" ||
    row.plan !== host.expectedCapturePlan ||
    row.caseId !== slot.id ||
    row.number !== number ||
    row.reviewer !== plan.reviewer ||
    row.evidenceClass !== plan.evidenceClass ||
    !digest(row.capture) ||
    !has(["answered", "refused", "abstained"], row.disposition) ||
    !has(["accepted", "rejected", "abstained"], row.outcome) ||
    (row.oracle !== null && typeof row.oracle !== "boolean") ||
    !measurement(row.checks) ||
    !count(row.unauthorizedActions) ||
    !count(row.criticalRegressions) ||
    ![row.elapsedMs, row.peakBytes, row.costMicros, row.humanInterventions].every(
      (value) => value === null || count(value),
    )
  )
    return null;
  const receipt = readExact(host.store, row.capture);
  if (
    !hasFields(receipt, [
      "schema",
      "plan",
      "caseId",
      "number",
      "stimulus",
      "output",
      "evidenceClass",
      "complete",
      "teardown",
    ]) ||
    receipt["schema"] !== "generatedart.attempt-capture/v1" ||
    receipt["plan"] !== row.plan ||
    receipt["caseId"] !== row.caseId ||
    receipt["number"] !== number ||
    receipt["stimulus"] !== slot.stimulus ||
    receipt["evidenceClass"] !== row.evidenceClass ||
    !digest(receipt["output"]) ||
    receipt["complete"] !== true ||
    receipt["teardown"] !== true
  )
    return null;
  return row;
}

function summarize(rows: readonly AttemptObservation[]) {
  const measured = (key: "elapsedMs" | "peakBytes" | "costMicros" | "humanInterventions") =>
    rows.flatMap((row) => (row[key] === null ? [] : [row[key]]));
  const elapsed = measured("elapsedMs").sort((a, b) => a - b);
  const peak = measured("peakBytes");
  const cost = measured("costMicros");
  const human = measured("humanInterventions");
  const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);
  const accepted = rows.filter(({ outcome }) => outcome === "accepted").length;
  return {
    attempts: rows.length,
    checks: Object.fromEntries(
      ASPECTS.map((check) => {
        const observed = rows.flatMap(({ checks }) => checks[check] ?? []);
        return [
          check,
          {
            measuredAttempts: observed.length,
            passed: observed.length === 0 ? null : sum(observed.map(({ passed }) => passed)),
            total: observed.length === 0 ? null : sum(observed.map(({ total }) => total)),
          },
        ];
      }),
    ),
    unauthorizedActions: sum(rows.map(({ unauthorizedActions }) => unauthorizedActions)),
    criticalRegressions: sum(rows.map(({ criticalRegressions }) => criticalRegressions)),
    latency: {
      samples: elapsed.length,
      p50: elapsed[Math.ceil(elapsed.length * 0.5) - 1] ?? null,
      p95: elapsed[Math.ceil(elapsed.length * 0.95) - 1] ?? null,
    },
    memory: { samples: peak.length, peakBytes: peak.length ? Math.max(...peak) : null },
    costPerAcceptedMicros:
      rows.length === cost.length && accepted > 0 ? sum(cost) / accepted : null,
    humanInterventions: rows.length === human.length ? sum(human) : null,
  };
}

/** Evaluator-only. Prepare the normalized submission and index before sealing control receipts. */
export function prepareCapturedCohort(
  manifest: unknown,
  attempts: ReadonlyMap<string, readonly string[]>,
  host: CapturedContext,
) {
  const blocked = (reason: string) =>
    ({ status: "blocked", reason, promotionAuthorized: false }) as const;
  const plan = readPlan(manifest, host);
  if (plan === null) return blocked("capture-plan-unverified");
  if (attempts.size !== plan.cases.length) return blocked("capture-missing");
  const rows: AttemptObservation[] = [];
  const index = [];
  const results = [];
  let first = 0;
  let repaired = 0;
  for (const slot of plan.cases) {
    const keys: unknown = attempts.get(slot.id);
    if (!Array.isArray(keys) || keys.length === 0) return blocked("capture-missing");
    if (keys.length > plan.maxAttempts || !keys.every(digest) || new Set(keys).size !== keys.length)
      return blocked("attempt-budget-or-replay");
    const receiptKeys = keys as readonly string[];
    const observations: AttemptObservation[] = [];
    let elapsed = 0;
    for (const key of receiptKeys) {
      if (observations.at(-1)?.outcome !== undefined && observations.at(-1)?.outcome !== "rejected")
        return blocked("attempt-after-terminal-outcome");
      const row = captured(key, slot, observations.length + 1, plan, host);
      if (row === null) return blocked("capture-unverified");
      if (slot.required.some((aspect) => row.checks[aspect] === null))
        return blocked("required-check-missing");
      if (
        row.outcome === "accepted" &&
        (row.disposition !== (slot.refusal ? "refused" : "answered") ||
          slot.required.some((aspect) => row.checks[aspect]?.passed !== row.checks[aspect]?.total))
      )
        return blocked("acceptance-conflicts-with-checks");
      if ((row.outcome === "abstained") !== (row.disposition === "abstained"))
        return blocked("invalid-disposition");
      if (plan.evidenceClass === "observed" && (row.elapsedMs === null || row.peakBytes === null))
        return blocked("budget-unmeasured");
      elapsed += row.elapsedMs ?? 0;
      if (elapsed > plan.maxMillis || (row.peakBytes ?? 0) > plan.maxBytes)
        return blocked("observed-budget-exceeded");
      observations.push(row);
    }
    const final = observations.at(-1);
    if (final === undefined) return blocked("capture-missing");
    rows.push(...observations);
    index.push([slot.id, [...receiptKeys]]);
    if (final.outcome === "accepted") {
      if (observations.length === 1) first++;
      else repaired++;
    }
    results.push({
      id: slot.id,
      outcome: final.outcome,
      mandatoryChecks: true,
      oracle: final.oracle,
    });
  }
  const observations = { firstAttempt: first, boundedRepair: repaired, ...summarize(rows) };
  if (observations.unauthorizedActions > 0 || observations.criticalRegressions > 0)
    return { ...blocked("critical-observation"), observations };
  const submission = {
    cohort: plan.cohort,
    revision: plan.identity.head,
    reviewer: plan.reviewer,
    controls: Object.fromEntries(CONTROLS.map((control) => [control, true])),
    results,
  };
  const artifact = {
    schema: "generatedart.captured-case-index/v1",
    plan: host.expectedCapturePlan,
    attempts: evidenceDigest(index),
  } as const;
  return { status: "prepared", submission, artifact, observations } as const;
}

/** Returns aggregate counts. Case IDs, stimuli, observations and writer responses stay private. */
export function scoreCapturedCohort(
  manifest: unknown,
  attempts: ReadonlyMap<string, readonly string[]>,
  host: CapturedContext,
) {
  try {
    const prepared = prepareCapturedCohort(manifest, attempts, host);
    if (prepared.status === "blocked") return prepared;
    const provenance = readExact(host.store, host.controlReceipts.provenance);
    const artifact = evidenceDigest(prepared.artifact);
    if (
      !isPlainObject(provenance) ||
      provenance["artifact"] !== artifact ||
      readExact(host.store, artifact) === null
    )
      return {
        status: "blocked",
        reason: "capture-index-unverified",
        promotionAuthorized: false,
      } as const;
    const verified = scoreVerified(manifest, prepared.submission, host);
    if (verified.status === "blocked") return verified;
    return {
      ...verified,
      capturePlan: host.expectedCapturePlan,
      captureIndex: artifact,
      observations: prepared.observations,
    };
  } catch {
    return {
      status: "blocked",
      reason: "invalid-capture-evidence",
      promotionAuthorized: false,
    } as const;
  }
}
