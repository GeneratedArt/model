import {
  evidenceDigest,
  hasFields,
  exactIdentity,
  readExact,
  SHA,
  LABEL,
  type EvidenceClass,
  type Identity,
  type State,
  type RecordStore,
} from "../../protocol/src/evidence.ts";

export const PROFILES = {
  portable: ["ts.workspace"],
  offline: ["python.unit", "rust.unit", "ts.workspace"],
  container: ["runner.isolation", "runner.cleanup", "runner.cancel"],
  vm: ["browser.vm", "browser.capture.embedded", "browser.capture.direct", "browser.cleanup"],
  native: ["native.identity", "native.locality", "native.inference"],
  gpu: ["gpu.physical", "gpu.precision", "gpu.render"],
  "cloud-readonly": ["cloud.consent", "cloud.identity", "cloud.benchmark"],
} as const;
export type Profile = keyof typeof PROFILES;
export interface CheckRun {
  id: string;
  state: State;
  reason: string | null;
  artifact: string | null;
}
export interface ProfileRun {
  schema: string;
  profile: Profile;
  identity: Identity;
  evidenceClass: EvidenceClass;
  author: string;
  reviewer: string;
  cohort: string;
  fixture: string;
  platform: string;
  capability: string;
  exitCode: number;
  checks: readonly CheckRun[];
}
export interface ProfileRequest {
  profile: Profile;
  /** Required run IDs are frozen by the workflow owner before CI. Include all planned retries. */
  attempts: readonly (string | null)[];
  identity: Identity;
  cohort: string;
  fixture: string;
  platform: string;
  capability: string;
  reviewer: string;
}
const states = ["pass", "fail", "skipped", "missing", "unsupported"];

export function assessProfile(request: ProfileRequest, store: RecordStore) {
  const profile = request.profile;
  const bad = (reason: string) =>
    ({ status: "blocked", reason, profile, promotionAuthorized: false }) as const;
  if (
    !Object.hasOwn(PROFILES, profile) ||
    request.attempts.length === 0 ||
    request.attempts.length > 8 ||
    !LABEL.test(request.platform) ||
    !SHA.test(request.cohort) ||
    !SHA.test(request.fixture) ||
    !SHA.test(request.capability) ||
    !SHA.test(request.reviewer)
  )
    return bad("invalid-plan");
  const actual = request.attempts.filter((attempt): attempt is string => attempt !== null);
  if (new Set(actual).size !== actual.length) return bad("repeated-attempt");
  const required: readonly string[] = PROFILES[profile];
  const evidenceClasses = new Set<EvidenceClass>();
  const attempts = [];
  for (const digest of request.attempts) {
    const counts = { pass: 0, fail: 0, skipped: 0, missing: 0, unsupported: 0 };
    if (digest === null) {
      attempts.push({
        exitCode: null,
        counts: { ...counts, missing: required.length },
        missing: [...required],
      });
      continue;
    }
    const run = readExact(store, digest) as ProfileRun | null;
    if (
      !run ||
      run.schema !== "generatedart.profile-run/v1" ||
      run.profile !== profile ||
      !exactIdentity(run.identity, request.identity) ||
      run.cohort !== request.cohort ||
      run.fixture !== request.fixture ||
      run.platform !== request.platform ||
      run.capability !== request.capability ||
      !SHA.test(run.author) ||
      run.author === run.reviewer ||
      run.reviewer !== request.reviewer ||
      !["observed", "synthetic"].includes(run.evidenceClass) ||
      !Number.isSafeInteger(run.exitCode) ||
      run.exitCode < 0 ||
      !Array.isArray(run.checks) ||
      run.checks.length > 10000
    )
      return bad("invalid-or-unverified-receipt");
    evidenceClasses.add(run.evidenceClass);
    const ids = new Set<string>();
    const passed = new Set<string>();
    const checks: readonly unknown[] = run.checks;
    for (const raw of checks) {
      if (!hasFields(raw, ["id", "state", "reason", "artifact"])) return bad("invalid-check");
      const check = raw as unknown as CheckRun;
      if (
        !LABEL.test(check.id) ||
        ids.has(check.id) ||
        !states.includes(check.state) ||
        (check.state === "pass" || check.state === "fail"
          ? check.artifact === null ||
            readExact(store, check.artifact) === null ||
            check.reason !== null
          : check.reason === null || !LABEL.test(check.reason) || check.artifact !== null)
      )
        return bad("invalid-check");
      ids.add(check.id);
      if (check.state === "pass") passed.add(check.id);
      counts[check.state]++;
    }
    const missing = required.filter((id) => !ids.has(id));
    counts.missing += missing.length;
    const requiredGreen = required.every((id) => passed.has(id));
    attempts.push({ exitCode: run.exitCode, counts, missing, requiredGreen });
  }
  const complete = attempts.every(
    (attempt) => attempt.exitCode === 0 && attempt.requiredGreen && attempt.counts.fail === 0,
  );
  const observed = evidenceClasses.size === 1 && evidenceClasses.has("observed");
  const summary = { profile, attempts, complete, evidenceClasses: [...evidenceClasses].sort() };
  return {
    ...summary,
    digest: evidenceDigest({ summary, request }),
    status: !complete ? "incomplete" : observed ? "observed-pass" : "fixture-pass",
    promotionAuthorized: false,
  } as const;
}

/** Compose every runtime lane for one exact specialist model and toolchain. */
export function assessRuntimePortfolio(
  identity: Identity,
  requests: readonly ProfileRequest[],
  store: RecordStore,
) {
  const profiles = Object.keys(PROFILES) as Profile[];
  if (
    !exactIdentity(identity, identity) ||
    requests.length > profiles.length ||
    new Set(requests.map(({ profile }) => profile)).size !== requests.length ||
    requests.some(
      (request) =>
        !Object.hasOwn(PROFILES, request.profile) || !exactIdentity(request.identity, identity),
    )
  )
    throw new Error("invalid-runtime-portfolio");
  return {
    schema: "generatedart.runtime-portfolio/v1",
    identity,
    rows: profiles.map((profile) => {
      const request = requests.find((entry) => entry.profile === profile);
      if (request === undefined) return { profile, assessment: null, status: "missing" } as const;
      const assessment = assessProfile(request, store);
      return { profile, assessment, status: assessment.status };
    }),
    promotionAuthorized: false,
  } as const;
}
