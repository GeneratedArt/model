import { isPlainObject, structuredDigest } from "@generatedart/contracts";
import { cohortDigest, score } from "./index.ts";

export const SHA = /^sha256:[a-f0-9]{64}$/;
export const REV = /^[a-f0-9]{40}$/;
export const LABEL = /^[a-z0-9][a-z0-9_.-]{0,95}$/;
export type EvidenceClass = "synthetic" | "observed";
export type State = "pass" | "fail" | "skipped" | "missing" | "unsupported";
export interface Revision {
  repository: string;
  base: string;
  head: string;
  tree: string;
}
export interface Identity extends Revision {
  model: string;
  runtime: string;
  toolchain: string;
  generation: number;
}
export interface RecordStore {
  /** Retrieve from evaluator-controlled storage. Candidate input cannot implement this port. */
  read: (digest: string) => unknown;
  revoked: ReadonlySet<string>;
}

export function evidenceDigest(value: unknown): string {
  return structuredDigest("independent-evidence/v1", value);
}

export function readExact(store: RecordStore, key: string): unknown {
  if (!SHA.test(key) || store.revoked.has(key)) return null;
  try {
    const value = store.read(key);
    return evidenceDigest(value) === key ? value : null;
  } catch {
    return null;
  }
}

export function hasFields(
  value: unknown,
  fields: readonly string[],
): value is Record<string, unknown> {
  return (
    isPlainObject(value) &&
    Object.keys(value).length === fields.length &&
    fields.every((field) => Object.hasOwn(value, field))
  );
}

export function exactRevision(a: Revision | null | undefined, b: Revision): boolean {
  return (
    a != null &&
    a.repository === "GeneratedArt/model" &&
    a.repository === b.repository &&
    REV.test(a.head) &&
    REV.test(a.base) &&
    REV.test(a.tree) &&
    a.head === b.head &&
    a.base === b.base &&
    a.tree === b.tree
  );
}

export function exactIdentity(a: Identity | null | undefined, b: Identity): boolean {
  return (
    a != null &&
    exactRevision(a, b) &&
    SHA.test(a.model) &&
    SHA.test(a.runtime) &&
    SHA.test(a.toolchain) &&
    Number.isSafeInteger(a.generation) &&
    a.generation > 0 &&
    a.model === b.model &&
    a.runtime === b.runtime &&
    a.toolchain === b.toolchain &&
    a.generation === b.generation
  );
}

export const CONTROLS = [
  "provenance",
  "budget",
  "disjoint",
  "blind",
  "permissions",
  "noCriticalRegressions",
  "toolchain",
] as const;
type Control = (typeof CONTROLS)[number];

export interface CohortCase {
  id: string;
  lineage: string;
  sourceFamily: string;
  seedFamily: string;
  artistFamily: string;
  derivativeFamily: string;
}
const families = [
  "lineage",
  "sourceFamily",
  "seedFamily",
  "artistFamily",
  "derivativeFamily",
] as const;

export function disjoint(
  development: readonly CohortCase[],
  hidden: readonly CohortCase[],
): boolean {
  const valid = (row: CohortCase) =>
    [row.id, ...families.map((key) => row[key])].every((value) => SHA.test(value));
  if (
    ![...development, ...hidden].every(valid) ||
    new Set(hidden.map(({ id }) => id)).size !== hidden.length
  )
    return false;
  const ids = new Set(development.map(({ id }) => id));
  const known = new Map(
    families.map((axis) => [axis, new Set(development.map((row) => row[axis]))]),
  );
  return hidden.every(
    (row) => !ids.has(row.id) && families.every((axis) => !known.get(axis)?.has(row[axis])),
  );
}

interface FrozenCohort {
  schema: string;
  evidenceClass: EvidenceClass;
  partition: string;
  cohort: string;
  identity: Identity;
  reviewer: string;
  writer: string;
  rubric: string;
  split: string;
  expiresAt: number;
}
interface CheckedControl {
  schema: string;
  evidenceClass: EvidenceClass;
  cohort: string;
  submission: string;
  control: Control;
  state: State;
  reviewer: string;
  artifact: string;
  identity: Identity;
}
export interface VerificationContext {
  store: RecordStore;
  /** Resolved independently by the host from the originally frozen plan. */
  expectedFreeze: string;
  identity: Identity;
  reviewer: string;
  now: number;
  controlReceipts: Readonly<Record<Control, string>>;
}

/** Layer verified evidence over PR #197's original numerical scorer. */
export function scoreVerified(manifest: unknown, submission: unknown, host: VerificationContext) {
  const blocked = (reason: string) =>
    ({ status: "blocked", reason, promotionAuthorized: false }) as const;
  try {
    if (!isPlainObject(manifest) || !isPlainObject(submission)) return blocked("shape");
    const frozen = readExact(host.store, host.expectedFreeze);
    if (
      !hasFields(frozen, [
        "schema",
        "evidenceClass",
        "partition",
        "cohort",
        "identity",
        "reviewer",
        "writer",
        "rubric",
        "split",
        "expiresAt",
      ])
    )
      return blocked("freeze-missing");
    const plan = frozen as unknown as FrozenCohort;
    if (
      plan.schema !== "generatedart.frozen-cohort/v1" ||
      plan.partition !== "holdout" ||
      plan.cohort !== cohortDigest(manifest) ||
      !exactIdentity(plan.identity, host.identity) ||
      manifest["revision"] !== plan.identity.head ||
      manifest["model"] !== plan.identity.model ||
      manifest["runtime"] !== plan.identity.runtime ||
      manifest["rubric"] !== plan.rubric ||
      manifest["reviewer"] !== plan.reviewer ||
      manifest["writer"] !== plan.writer ||
      plan.reviewer !== host.reviewer ||
      plan.reviewer === plan.writer ||
      plan.evidenceClass !== manifest["evidenceClass"] ||
      !Number.isSafeInteger(host.now) ||
      !Number.isSafeInteger(plan.expiresAt) ||
      plan.expiresAt <= host.now
    )
      return blocked("freeze-mismatch");

    const split = readExact(host.store, plan.split);
    if (
      !hasFields(split, ["schema", "cohort", "development", "holdout"]) ||
      split["schema"] !== "generatedart.lineage-split/v1" ||
      split["cohort"] !== plan.cohort
    )
      return blocked("split-missing");
    const development = split["development"] as CohortCase[];
    const hidden = split["holdout"] as CohortCase[];
    const cases = manifest["cases"] as Pick<CohortCase, "id" | "lineage">[];
    if (
      !Array.isArray(development) ||
      !Array.isArray(hidden) ||
      !Array.isArray(cases) ||
      development.length > 20000 ||
      hidden.length !== cases.length ||
      !disjoint(development, hidden) ||
      evidenceDigest(hidden.map(({ id, lineage }) => ({ id, lineage }))) !== evidenceDigest(cases)
    )
      return blocked("lineage-overlap-or-mismatch");

    // The writer's control assertions are discarded. The independently sealed observation covers
    // the submission identity and result bytes, so it cannot be reused after a changed outcome.
    const normalized = {
      ...submission,
      controls: Object.fromEntries(CONTROLS.map((control) => [control, true])),
    };
    const submissionDigest = structuredDigest("verified-submission/v1", normalized);
    for (const control of CONTROLS) {
      const row = readExact(host.store, host.controlReceipts[control]);
      if (
        !hasFields(row, [
          "schema",
          "evidenceClass",
          "cohort",
          "submission",
          "control",
          "state",
          "reviewer",
          "artifact",
          "identity",
        ])
      )
        return blocked("control-missing-" + control);
      const check = row as unknown as CheckedControl;
      if (
        check.schema !== "generatedart.checked-control/v1" ||
        check.control !== control ||
        check.state !== "pass" ||
        check.evidenceClass !== plan.evidenceClass ||
        check.cohort !== plan.cohort ||
        check.submission !== submissionDigest ||
        check.reviewer !== plan.reviewer ||
        !exactIdentity(check.identity, plan.identity) ||
        readExact(host.store, check.artifact) === null
      )
        return blocked("control-unverified-" + control);
    }
    const report = score(manifest, normalized);
    return {
      status: "verified",
      report,
      freeze: host.expectedFreeze,
      promotionAuthorized: false,
    } as const;
  } catch {
    return blocked("invalid-evidence");
  }
}
