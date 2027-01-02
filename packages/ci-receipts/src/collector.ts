import { sha256, SHA256 } from "@generatedart/security-policy";
import {
  checkManifest,
  checkProvider,
  parseManifest,
  type Expectation,
  type ProviderRecord,
} from "./identity.ts";
import { PARSERS, type Outcome } from "./parsers.ts";
import type { Redactor } from "./redact.ts";
import { Reject, type RejectReason } from "./reject.ts";
import { type Observation, ReceiptStore } from "./store.ts";
import { decodeUtf8 } from "./strict-json.ts";
import { download, type TransferOptions, type Transport } from "./transfer.ts";
import { CI_ARCHIVE_LIMITS, readZip, type ArchiveLimits } from "./zip.ts";

export const MANIFEST_NAME = "receipt-manifest.json";

export interface CollectDeps {
  transport: Transport;
  transfer: Omit<TransferOptions, "trustedDigest">;
  store: ReceiptStore;
  redactor: Redactor;
  limits?: ArchiveLimits;
}

/** Nothing here can be read as a CI result. `unavailable` is a collector fault. */
export type CollectResult =
  | { status: "recorded" | "duplicate"; runKey: string; assertions: number; complete: boolean }
  | { status: "quarantined"; runKey: string; reason: RejectReason }
  | { status: "unavailable"; runKey: string };

export async function collect(
  want: Expectation,
  provider: ProviderRecord,
  deps: CollectDeps,
): Promise<CollectResult> {
  const runKey = ReceiptStore.runKey(want);
  let attributed = false;
  // A real digest or a fixed word, never raw input. Letter case is not a difference.
  const digest = (provider.artifact as { digest: unknown } | undefined)?.digest;
  const lower = typeof digest === "string" ? digest.toLowerCase() : "";
  const claimed = SHA256.test(lower) ? lower : "none";
  try {
    let binding;
    try {
      binding = checkProvider(want, provider);
      attributed = true;
    } catch (err) {
      // Expiry is checked after the attribution, so the artifact is from this run.
      attributed = err instanceof Reject && err.reason === "ARTIFACT_EXPIRED";
      throw err;
    }
    // Known before the download, which may fail and would then hide it.
    if (claimed !== "none" && deps.store.contradicts(runKey, claimed)) throw new Reject("CONFLICT");
    const bytes = await download(provider.artifact.downloadUrl, deps.transport, {
      ...deps.transfer,
      trustedDigest: provider.artifact.digest,
    });
    const artifactDigest = sha256(bytes);
    const members = readZip(bytes, deps.limits ?? CI_ARCHIVE_LIMITS);
    const manifestBytes = members.get(MANIFEST_NAME);
    if (!manifestBytes) throw new Reject("MANIFEST_MISSING");
    const manifest = parseManifest(manifestBytes);
    checkManifest(want, manifest);

    // Exactly the declared members, with the declared bytes.
    if (manifest.members.length === 0 || members.size !== manifest.members.length + 1)
      throw new Reject("MEMBER_MISMATCH");
    const rows = new Map<string, Observation>();
    let complete = true;
    for (const member of manifest.members) {
      const data = members.get(member.path);
      if (
        !data ||
        member.path === MANIFEST_NAME ||
        data.length !== member.bytes ||
        sha256(data) !== member.sha256
      )
        throw new Reject("MEMBER_MISMATCH");
      const report = PARSERS[member.format](decodeUtf8(data), member.path, deps.redactor);
      complete &&= report.complete;
      for (const a of report.assertions) {
        if (rows.has(a.id)) throw new Reject("DUPLICATE_ASSERTION");
        // A cut-off report cannot vouch for the passes that did get printed.
        let outcome: Outcome = a.outcome;
        if (!report.complete && outcome === "pass") outcome = "incomplete";
        if (want.advisory) outcome = "advisory";
        rows.set(a.id, {
          schema: "generatedart.ci-observation/v2",
          evidenceClass: binding.evidenceClass,
          repository: want.repository,
          testedSha: want.testedSha,
          workflowPath: want.workflowPath,
          runId: want.runId,
          attempt: want.attempt,
          job: want.job,
          jobId: want.jobId,
          artifactName: want.artifactName,
          artifactDigest,
          patchDigest: want.patchDigest,
          oracleDigest: want.oracleDigest,
          assertionId: a.id,
          assertionName: a.name,
          outcome,
        });
      }
    }
    const ordered = [...rows.values()].sort((a, b) => (a.assertionId < b.assertionId ? -1 : 1));
    const status = deps.store.commit(runKey, artifactDigest, ordered);
    // Two artifacts disagree about this run, so a later good one settles nothing.
    if (deps.store.isDisputed(runKey)) throw new Reject("CONFLICT");
    return {
      status,
      runKey,
      assertions: ordered.length,
      complete,
    };
  } catch (err) {
    if (!(err instanceof Reject)) return { status: "unavailable", runKey };
    try {
      deps.store.quarantine(runKey, err.reason, claimed, attributed);
    } catch {
      return { status: "unavailable", runKey };
    }
    return { status: "quarantined", runKey, reason: err.reason };
  }
}

const IDENTITY = [
  "repository",
  "testedSha",
  "workflowPath",
  "runId",
  "attempt",
  "job",
  "jobId",
  "artifactName",
  "patchDigest",
  "oracleDigest",
] as const;

export interface Assessment {
  verdict: "verified-pass" | "synthetic-pass" | "fail" | "not-proven";
  evidenceClass: Observation["evidenceClass"] | null;
  byOutcome: Record<Outcome, number>;
  unexpected: number;
}

/**
 * Compares observations with an inventory fixed in advance. Only a complete
 * set of real passes is verified. `null` observations mean no usable evidence.
 * Rows from another run, or two rows for one assertion, are an error.
 */
export function assess(
  want: Expectation,
  required: readonly string[],
  observations: readonly Observation[] | null,
): Assessment {
  const byOutcome: Record<Outcome, number> = {
    pass: 0,
    fail: 0,
    skip: 0,
    incomplete: 0,
    missing: 0,
    advisory: 0,
  };
  const seen = new Map<string, Outcome>();
  const evidenceClass = observations?.[0]?.evidenceClass ?? null;
  for (const row of observations ?? []) {
    if (
      IDENTITY.some((k) => row[k] !== want[k]) ||
      row.artifactDigest !== observations?.[0]?.artifactDigest ||
      row.evidenceClass !== evidenceClass
    )
      throw new Reject("ATTRIBUTION_MISMATCH", "observation");
    if (seen.has(row.assertionId)) throw new Reject("DUPLICATE_ASSERTION");
    seen.set(row.assertionId, row.outcome);
  }
  const wanted = new Set(required);
  for (const id of wanted) byOutcome[seen.get(id) ?? "missing"]++;
  let unexpected = 0;
  let extraFailure = false;
  for (const [id, outcome] of seen) {
    if (wanted.has(id)) continue;
    unexpected++;
    if (outcome === "fail") extraFailure = true;
  }
  const verdict =
    byOutcome.fail > 0 || extraFailure
      ? "fail"
      : wanted.size > 0 && byOutcome.pass === wanted.size
        ? evidenceClass === "observed"
          ? "verified-pass"
          : "synthetic-pass"
        : "not-proven";
  return { verdict, evidenceClass, byOutcome, unexpected };
}

/**
 * Reports the two side by side. The gate value is passed through untouched. A
 * gate that is neither success nor failure has nothing to compare.
 */
export function compareWithGate<G extends string | null>(
  gate: G,
  sidecar: Assessment["verdict"],
): { gate: G; sidecar: Assessment["verdict"]; agrees: boolean | null } {
  const agrees =
    sidecar === "not-proven" ||
    sidecar === "synthetic-pass" ||
    (gate !== "success" && gate !== "failure")
      ? null
      : (gate === "success") === (sidecar === "verified-pass");
  return { gate, sidecar, agrees };
}
