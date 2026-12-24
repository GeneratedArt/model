import { structuredDigest } from "@generatedart/contracts";
import { IpfsError, parseCid } from "@generatedart/ipfs-provenance";
import { admit, type Admission } from "./admit.ts";
import type { Evidence, Observation } from "./evidence.ts";
import {
  DOCUMENTED_POLICY,
  IMPLEMENTED_POLICY,
  type ReviewPolicy,
  VALIDATION_JOBS,
  VALIDATION_WORKFLOW,
} from "./policy.ts";

export const STEPS = [
  "onboarding",
  "repository",
  "codeowners",
  "protection",
  "review",
  "validation",
  "source",
  "tag",
  "release",
  "pin",
  "publish",
] as const;
export type StepName = (typeof STEPS)[number];

/** `missing` means nobody showed it. `failed` means evidence shows it is wrong. */
export type StepState = "satisfied" | "failed" | "missing";

export interface Step {
  state: StepState;
  reasons: string[];
  /** IDs of the evidence this answer rests on. */
  evidence: string[];
}

export interface ReleaseQuery {
  repository: { id: number; fullName: string };
  tag: string;
  artist: string;
  /** Curator logins from a source outside the artwork repository. */
  curators: string[];
  policy: ReviewPolicy;
}

export interface ReleaseTrace {
  schema: "generatedart.release-trace";
  version: 1;
  repository: string;
  tag: string;
  /** From the release notes. Null when absent or when the release step failed. */
  bundleCid: string | null;
  metadataCid: string | null;
  /** `synthetic` when any admitted evidence is, and `none` when nothing was admitted. */
  evidenceClass: "observed" | "synthetic" | "none";
  policy: string;
  verdict: "verified" | "incomplete" | "blocked";
  steps: Record<StepName, Step>;
  /** The review step under each known policy, so that a disagreement stays visible. */
  reviewByPolicy: Record<string, Step>;
  refused: Admission["refused"];
  duplicates: string[];
  digest: string;
}

type Kind = Observation["kind"];
type Of<K extends Kind> = Extract<Observation, { kind: K }>;
interface Seen<K extends Kind> {
  id: string;
  at: string;
  value: Of<K>;
}

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
const step = (state: StepState, evidence: { id: string }[], ...reasons: string[]): Step => ({
  state,
  reasons: [...new Set(reasons)].sort(),
  evidence: [...new Set(evidence.map((e) => e.id))].sort(),
});
/** Failure wins over missing, and both win over satisfied. */
const settle = (evidence: { id: string }[], failed: string[], missing: string[]): Step =>
  failed.length > 0
    ? step("failed", evidence, ...failed, ...missing)
    : step(missing.length > 0 ? "missing" : "satisfied", evidence, ...missing);

class View {
  private readonly accepted: Evidence[];

  constructor(accepted: Evidence[]) {
    this.accepted = accepted;
  }

  all<K extends Kind>(kind: K, where: (value: Of<K>) => boolean = () => true): Seen<K>[] {
    return this.accepted.flatMap((e) => {
      if (e.observation.kind !== kind) return [];
      const value = e.observation as Of<K>;
      return where(value) ? [{ id: e.id, at: e.at, value }] : [];
    });
  }
}

/** SemVer order of `vX.Y.Z`. Null when the tag has another shape, which the publish API refuses. */
function versionOf(tag: string): number[] | null {
  const match = /^v(\d+)\.(\d+)\.(\d+)$/.exec(tag);
  return match === null ? null : match.slice(1).map(Number);
}

function newer(a: string, b: string): boolean {
  const [x, y] = [versionOf(a), versionOf(b)];
  if (x === null || y === null) return false;
  const at = x.findIndex((n, i) => n !== y[i]);
  return at >= 0 && (x[at] ?? 0) > (y[at] ?? 0);
}

function latest<T extends { at: string }>(items: T[]): T | undefined {
  return items.reduce<T | undefined>(
    (a, b) => (a === undefined || b.at >= a.at ? b : a),
    undefined,
  );
}

/** Everything seen at the latest instant. Ties are kept so that the worst one can decide. */
function latestAll<T extends { at: string }>(items: T[]): T[] {
  const last = latest(items);
  return items.filter((i) => i.at === last?.at);
}

function onboarding(view: View, query: ReleaseQuery, source: Source): Step {
  const seen = view.all("application", (a) => same(a.artist, query.artist));
  // The last label decides, so an approval that was followed by any other label does not count.
  const now = latestAll(seen);
  if (now.length > 0 && now.every((s) => s.value.label === "approved")) {
    // The artist also had to be approved when the work was merged.
    const before = atMerge(seen, source);
    return before.length > 0 && before.every((s) => s.value.label === "approved")
      ? step("satisfied", seen)
      : step("failed", seen, "application_after_merge");
  }
  return step("missing", seen, seen.length > 0 ? "application_not_approved" : "application_absent");
}

function repositoryStep(view: View): Step {
  const seen = view.all("repository");
  if (seen.length === 0) return step("missing", [], "origin_unknown");
  const bare = seen.some((s) => s.value.origin === "bare");
  return settle(seen, bare ? ["bare_repository"] : [], []);
}

/**
 * State in force at the merge. A reading taken only afterwards cannot show what applied then. Without
 * a merge, the latest reading is used.
 */
function atMerge<T extends { at: string }>(items: T[], { mergedAt }: Source): T[] {
  return latestAll(mergedAt === null ? items : items.filter((i) => i.at <= mergedAt));
}

function codeowners(view: View, source: Source): Step {
  const seen = view.all("codeowners");
  const now = atMerge(seen, source);
  if (now.length === 0) {
    return step("missing", seen, seen.length > 0 ? "codeowners_after_merge" : "codeowners_absent");
  }
  const owned = now.every((s) => s.value.curatorsOwnWorkflows);
  return settle(now, owned ? [] : ["workflows_not_curator_owned"], []);
}

function protection(view: View, source: Source): Step {
  const { pull } = source;
  const seen = view.all("protection");
  const now = atMerge(seen, source);
  if (now.length === 0) {
    return step("missing", seen, seen.length > 0 ? "protection_after_merge" : "protection_absent");
  }
  const checks = view.all("check");
  // GitHub matches a required context against the job name. One that no job reports cannot pass.
  const reported = new Set(checks.map((c) => c.value.name));
  const failed: string[] = [];
  for (const { value } of now) {
    const required = value.requiredChecks;
    if (required.length === 0) failed.push("no_required_check");
    else if (!required.some((name) => VALIDATION_JOBS.includes(name))) {
      failed.push("validation_not_required");
    }
    if (value.requiredApprovals < 1) failed.push("no_required_review");
    if (!value.codeOwnerReviews) failed.push("code_owner_review_optional");
    if (checks.length > 0 && required.some((name) => !reported.has(name))) {
      failed.push("required_check_never_reported");
    }
    // Without the merged pull request its head is unknown. The review step then reports that.
    if (pull === undefined) continue;
    for (const name of required.filter((n) => reported.has(n))) {
      const own = checks.filter((c) => c.value.name === name && c.value.head === pull.value.head);
      // Workflows can share a job name. A pass in one does not hide a failure in another.
      const results = [...Map.groupBy(own, (c) => c.value.workflow)]
        // The validation workflow is judged in its own step.
        .filter(([workflow]) => workflow !== VALIDATION_WORKFLOW || !VALIDATION_JOBS.includes(name))
        .map(([, runs]) => ({ before: atMerge(runs, source), now: latestAll(runs) }));
      const passed = results.every(
        ({ before, now }) =>
          before.length > 0 && [...before, ...now].every((c) => c.value.conclusion === "success"),
      );
      if (own.length === 0 || !passed) {
        failed.push("required_check_not_successful");
      }
    }
  }
  return settle(now, failed, []);
}

/** The merged pull request whose merge commit is the tag's commit. */
interface Source {
  pull: Seen<"pull_request"> | undefined;
  /** When it was merged. A later copy of the same fact does not move this. */
  mergedAt: string | null;
  tagCommit: string | null;
}

function review(
  view: View,
  query: ReleaseQuery,
  { pull, mergedAt }: Source,
  policy: ReviewPolicy,
): Step {
  if (pull === undefined || mergedAt === null) return step("missing", [], "pull_request_unknown");
  const reviews = view.all(
    "review",
    (r) => r.number === pull.value.number && r.state !== "commented",
  );
  const missing: string[] = [];
  if (
    policy.panel !== null &&
    new Set(query.curators.map((c) => c.toLowerCase())).size !== policy.panel
  ) {
    missing.push("panel_size_differs");
  }
  const failed: string[] = [];
  let approvals = 0;
  for (const [reviewer, own] of Map.groupBy(reviews, (r) => r.value.reviewer.toLowerCase())) {
    const now = latestAll(own);
    const current = now.find((r) => r.value.state !== "approved") ?? now[0];
    if (current === undefined || !query.curators.some((c) => same(c, reviewer))) continue;
    // The review that counts is the one in force at the merge. A later one came too late.
    const before = latestAll(own.filter((r) => r.at <= mergedAt));
    if (before.some((r) => r.value.state === "changes_requested")) {
      // Merged over an objection. Approving or dismissing it afterwards does not undo that.
      failed.push("changes_requested");
      continue;
    }
    if (current.value.state === "dismissed") continue;
    if (current.value.state === "changes_requested") failed.push("changes_requested");
    else if (same(reviewer, pull.value.author) || same(reviewer, query.artist)) {
      failed.push("self_review");
    } else {
      if (before.length === 0 || before.some((r) => r.value.state !== "approved")) {
        failed.push("review_after_merge");
      } else if (before.some((r) => r.value.commit !== pull.value.head)) {
        failed.push("stale_review");
      } else approvals += 1;
    }
  }
  if (approvals < policy.approvals) missing.push("approvals_insufficient");
  // An extra stale or self review does no harm once enough valid approvals exist.
  const harmful =
    approvals >= policy.approvals ? failed.filter((f) => f === "changes_requested") : failed;
  return settle([pull, ...reviews], harmful, missing);
}

/** Every job of the validation workflow counts. A later success of one job never hides another. */
function validation(view: View, { pull, mergedAt }: Source): Step {
  if (pull === undefined || mergedAt === null) {
    return step("missing", [], "pull_request_unknown");
  }
  const runs = view.all("check", (c) => c.workflow === VALIDATION_WORKFLOW);
  const atHead = runs.filter((c) => c.value.head === pull.value.head);
  if (atHead.length === 0) {
    return step("missing", runs, runs.length > 0 ? "check_on_other_commit" : "check_absent");
  }
  const used: Seen<"check">[] = [];
  const failed: string[] = [];
  const missing: string[] = [];
  const judge = (check: Seen<"check">): void => {
    const { conclusion } = check.value;
    if (conclusion === null) missing.push("check_unfinished");
    else if (conclusion === "skipped") failed.push("check_skipped");
    else if (conclusion !== "success") failed.push("check_not_successful");
  };
  for (const own of Map.groupBy(atHead, (c) => c.value.name).values()) {
    const now = latestAll(own);
    const before = latestAll(own.filter((c) => c.at <= mergedAt));
    used.push(...now, ...before);
    now.forEach(judge);
    // What counts is the result when the change was merged, not one obtained later.
    if (now.every((c) => c.value.conclusion === "success")) {
      if (before.length === 0 || before.some((c) => c.value.conclusion !== "success")) {
        failed.push("check_after_merge");
      }
    }
  }
  if (!atHead.some((c) => VALIDATION_JOBS.includes(c.value.name))) {
    missing.push("validation_job_absent");
  }
  return settle(used, failed, missing);
}

function sourceStep(view: View, { pull, tagCommit }: Source): Step {
  if (tagCommit === null) return step("missing", [], "tag_commit_unknown");
  if (pull === undefined) {
    const merged = view.all("pull_request", (p) => p.mergeCommit !== null);
    return merged.length > 0
      ? step("failed", merged, "tag_not_on_reviewed_merge")
      : step("missing", [], "merge_absent");
  }
  const trees = view.all("tree", (t) => t.commit === tagCommit || t.commit === pull.value.head);
  const treeOf = (commit: string): Set<string> =>
    new Set(trees.filter((t) => t.value.commit === commit).map((t) => t.value.tree));
  const [merged, head] = [treeOf(tagCommit), treeOf(pull.value.head)];
  if (merged.size !== 1 || head.size !== 1)
    return step("missing", [pull, ...trees], "tree_unknown");
  // The merge commit differs from the approved head. Equal trees show the content is the same.
  return settle(
    [pull, ...trees],
    [...merged].every((t) => head.has(t)) ? [] : ["merged_content_differs"],
    [],
  );
}

function tagStep(view: View, tag: string, { mergedAt }: Source): Step {
  const seen = view.all("tag", (t) => t.tag === tag);
  if (seen.length === 0) return step("missing", [], "tag_absent");
  const failed: string[] = [];
  if (seen.some((s) => s.value.commit === null)) failed.push("tag_deleted");
  if (new Set(seen.flatMap((s) => s.value.commit ?? [])).size > 1) failed.push("tag_moved");
  if (mergedAt !== null && seen.some((s) => s.at < mergedAt)) failed.push("tag_before_merge");
  return settle(seen, failed, versionOf(tag) === null ? ["tag_not_semver"] : []);
}

const validCid = (cid: string): boolean => {
  try {
    parseCid(cid);
    return true;
  } catch (error) {
    if (error instanceof IpfsError) return false;
    throw error;
  }
};

function releaseStep(view: View, tag: string, { mergedAt }: Source): Step {
  const seen = view.all("release", (r) => r.tag === tag);
  if (seen.length === 0) return step("missing", [], "release_absent");
  const failed: string[] = [];
  const missing: string[] = [];
  const bundles = new Set(seen.flatMap((s) => s.value.bundleCid ?? []));
  if (bundles.size > 1) failed.push("release_cid_changed");
  if (mergedAt !== null && seen.some((s) => s.at < mergedAt)) failed.push("released_before_merge");
  // Metadata may be published after the mint, so its absence is no fault. Changing it is.
  if (new Set(seen.flatMap((s) => s.value.metadataCid ?? [])).size > 1) {
    failed.push("metadata_cid_changed");
  }
  const named = seen.filter((s) => s.value.metadataCid !== null);
  if (seen.some((s) => s.value.metadataCid === null && named.some((n) => n.at <= s.at))) {
    failed.push("metadata_cid_withdrawn");
  }
  for (const { value } of seen) {
    if (value.metadataCid !== null && !validCid(value.metadataCid)) {
      failed.push("metadata_cid_invalid");
    }
    if (value.bundleCid === null) missing.push("bundle_cid_absent");
    else if (!validCid(value.bundleCid)) failed.push("bundle_cid_invalid");
    if (value.metadataCid !== null && value.metadataCid === value.bundleCid) {
      failed.push("metadata_reuses_bundle");
    }
  }
  return settle(seen, failed, missing);
}

const releaseCid = (view: View, tag: string): string | null =>
  latest(view.all("release", (r) => r.tag === tag))?.value.bundleCid ?? null;

/** Every CID the release names has to have been retrieved and hashed. */
function pin(view: View, tag: string): Step {
  const release = latest(view.all("release", (r) => r.tag === tag))?.value;
  if (release?.bundleCid == null) return step("missing", [], "bundle_cid_absent");
  const cids = new Set([
    release.bundleCid,
    ...(release.metadataCid === null ? [] : [release.metadataCid]),
  ]);
  const seen = view.all("pin", (p) => cids.has(p.cid));
  const failed: string[] = [];
  const missing: string[] = [];
  for (const cid of cids) {
    const own = seen.filter((s) => s.value.cid === cid);
    // The last attempt decides. An acknowledgement is not an attempt.
    const attempts = latestAll(own.filter((s) => s.value.retrieval !== "acknowledged"));
    if (attempts.some((s) => s.value.retrieval === "failed")) failed.push("retrieval_failed");
    else if (attempts.length === 0) {
      missing.push(own.length > 0 ? "only_acknowledged" : "pin_absent");
    }
  }
  return settle(seen, failed, missing);
}

function publish(view: View, tag: string): Step {
  const all = view.all("publish");
  const own = all.filter((p) => p.value.tag === tag);
  const accepted = own.filter((p) => p.value.accepted);
  const [first] = accepted;
  if (first === undefined) {
    return own.length > 0
      ? step("failed", own, "publish_rejected")
      : step("missing", [], "publish_absent");
  }
  const cids = new Set(accepted.map((p) => p.value.bundleCid));
  const failed: string[] = [];
  if (cids.size > 1) failed.push("published_cid_changed");
  const cid = releaseCid(view, tag);
  if (cid !== null && !cids.has(cid)) failed.push("published_other_cid");
  const released = view.all("release", (r) => r.tag === tag).map((r) => r.at);
  if (released.length > 0 && accepted.some((p) => released.every((at) => p.at < at))) {
    failed.push("published_before_release");
  }
  // The API stores one release per project, so an older tag published later replaces a newer one.
  const later = latest(accepted) ?? first;
  const overtaken = all.filter(
    (p) => p.value.accepted && newer(p.value.tag, tag) && p.at < later.at,
  );
  if (overtaken.length > 0) failed.push("published_out_of_order");
  return settle([...own, ...overtaken], failed, []);
}

/** The digest a trace must carry. It shows an edit, not who made the trace. */
export function traceDigest(trace: ReleaseTrace): string {
  const body = Object.entries(trace).filter(([key]) => key !== "digest");
  return structuredDigest("release-trace/v1", Object.fromEntries(body));
}

/**
 * Explains whether one tag is linked to the source that was reviewed. The answer does not depend on
 * the order of the evidence, and a verified verdict needs every step.
 */
export function traceRelease(query: ReleaseQuery, evidence: readonly Evidence[]): ReleaseTrace {
  const admission = admit(query.repository, evidence);
  const view = new View(admission.accepted);
  const { tag } = query;

  const commits = new Set(
    view.all("tag", (t) => t.tag === tag).flatMap((t) => t.value.commit ?? []),
  );
  const [only = null] = commits;
  const tagCommit = commits.size === 1 ? only : null;
  const merges = view.all(
    "pull_request",
    (p) => p.mergeCommit !== null && p.mergeCommit === tagCommit,
  );
  const pull = latest(merges);
  const mergedAt = merges.map((m) => m.at).sort()[0] ?? null;
  const source: Source = { pull, mergedAt, tagCommit };

  const steps: Record<StepName, Step> = {
    onboarding: onboarding(view, query, source),
    repository: repositoryStep(view),
    codeowners: codeowners(view, source),
    protection: protection(view, source),
    review: review(view, query, source, query.policy),
    validation: validation(view, source),
    source: sourceStep(view, source),
    tag: tagStep(view, tag, source),
    release: releaseStep(view, tag, source),
    pin: pin(view, tag),
    publish: publish(view, tag),
  };
  const release =
    steps.release.state === "failed"
      ? undefined
      : latest(view.all("release", (r) => r.tag === tag))?.value;
  const states = Object.values(steps).map((s) => s.state);
  const body = {
    schema: "generatedart.release-trace",
    version: 1,
    repository: query.repository.fullName,
    tag,
    bundleCid: release?.bundleCid ?? null,
    metadataCid: release?.metadataCid ?? null,
    evidenceClass: admission.accepted.some((e) => e.evidenceClass === "synthetic")
      ? "synthetic"
      : admission.accepted.length > 0
        ? "observed"
        : "none",
    policy: query.policy.name,
    verdict: states.includes("failed")
      ? "blocked"
      : states.includes("missing")
        ? "incomplete"
        : "verified",
    steps,
    reviewByPolicy: Object.fromEntries(
      [IMPLEMENTED_POLICY, DOCUMENTED_POLICY].map((p) => [p.name, review(view, query, source, p)]),
    ),
    refused: admission.refused,
    duplicates: admission.duplicates,
  } as const;
  return { ...body, digest: structuredDigest("release-trace/v1", body) };
}
