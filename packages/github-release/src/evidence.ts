/** One observed fact about an artwork repository. Each kind proves only what its fields say. */
export type Observation =
  /** A label on the artist's application issue. */
  | { kind: "application"; artist: string; label: string }
  /** `bare` is the API's fallback when the template is missing. It has no validation workflow. */
  | { kind: "repository"; origin: "template" | "bare" }
  | { kind: "codeowners"; curatorsOwnWorkflows: boolean }
  | {
      kind: "protection";
      requiredChecks: string[];
      requiredApprovals: number;
      codeOwnerReviews: boolean;
    }
  | {
      kind: "pull_request";
      number: number;
      author: string;
      head: string;
      mergeCommit: string | null;
    }
  | { kind: "review"; number: number; reviewer: string; state: ReviewState; commit: string }
  /** `name` is the check run (the job). `workflow` is the workflow that produced it. */
  | { kind: "check"; workflow: string; name: string; head: string; conclusion: string | null }
  | { kind: "tree"; commit: string; tree: string }
  /** What a tag pointed at when it was read. Null means it was gone. */
  | { kind: "tag"; tag: string; commit: string | null }
  | { kind: "release"; tag: string; bundleCid: string | null; metadataCid: string | null }
  /** `acknowledged` is a provider's word. `verified` means the bytes were retrieved and hashed. */
  | { kind: "pin"; cid: string; retrieval: "acknowledged" | "verified" | "failed" }
  | { kind: "publish"; tag: string; bundleCid: string; accepted: boolean };

export type ReviewState = "approved" | "changes_requested" | "commented" | "dismissed";

export interface Evidence {
  /** Webhook delivery ID, or the ID of a stored API snapshot. */
  id: string;
  channel: "webhook" | "snapshot";
  /** The signature verdict reached by whoever received the delivery. Never recomputed here. */
  signature: "valid" | "invalid" | "not_checked" | "not_applicable";
  evidenceClass: "observed" | "synthetic";
  /** Full name and immutable ID, because a name can be reused. */
  repository: { id: number; fullName: string };
  /**
   * When the event happened according to GitHub, such as `submitted_at`, `completed_at` or
   * `merged_at`. For state that has no event time (a tag, code owners, protection), when it was read.
   */
  at: string;
  observation: Observation;
}

type Check = (value: unknown) => boolean;
const text: Check = (v) => typeof v === "string" && v.length > 0 && v.length <= 300;
const sha: Check = (v) => typeof v === "string" && /^[0-9a-f]{40}$/.test(v);
const count: Check = (v) => Number.isSafeInteger(v) && (v as number) >= 0;
const flag: Check = (v) => typeof v === "boolean";
const orNull =
  (check: Check): Check =>
  (v) =>
    v === null || check(v);
const oneOf =
  (...allowed: string[]): Check =>
  (v) =>
    typeof v === "string" && allowed.includes(v);
const list: Check = (v) => Array.isArray(v) && v.every(text);
const instant: Check = (v) =>
  typeof v === "string" && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString() === v;

const OBSERVATIONS: Record<Observation["kind"], Record<string, Check>> = {
  application: { artist: text, label: text },
  repository: { origin: oneOf("template", "bare") },
  codeowners: { curatorsOwnWorkflows: flag },
  protection: { requiredChecks: list, requiredApprovals: count, codeOwnerReviews: flag },
  pull_request: { number: count, author: text, head: sha, mergeCommit: orNull(sha) },
  review: {
    number: count,
    reviewer: text,
    state: oneOf("approved", "changes_requested", "commented", "dismissed"),
    commit: sha,
  },
  check: { workflow: text, name: text, head: sha, conclusion: orNull(text) },
  tree: { commit: sha, tree: sha },
  tag: { tag: text, commit: orNull(sha) },
  release: { tag: text, bundleCid: orNull(text), metadataCid: orNull(text) },
  pin: { cid: text, retrieval: oneOf("acknowledged", "verified", "failed") },
  publish: { tag: text, bundleCid: text, accepted: flag },
};

export class EvidenceError extends Error {
  readonly pointer: string;

  constructor(pointer: string) {
    super(`invalid evidence at ${pointer}`);
    this.name = "EvidenceError";
    this.pointer = pointer;
  }
}

function closed(value: unknown, shape: Record<string, Check>, at: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new EvidenceError(at);
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!Object.hasOwn(shape, key)) throw new EvidenceError(`${at}/(unknown property)`);
  }
  for (const [key, check] of Object.entries(shape)) {
    if (!Object.hasOwn(record, key) || !check(record[key])) throw new EvidenceError(`${at}/${key}`);
  }
  return record;
}

/** Accepts only the exact shapes above. Unknown kinds, properties and values are errors. */
export function parseEvidence(input: unknown): Evidence[] {
  if (!Array.isArray(input)) throw new EvidenceError("/");
  return input.map((item: unknown, i) => {
    const at = `/${i}`;
    const record = closed(
      item,
      {
        id: text,
        channel: oneOf("webhook", "snapshot"),
        signature: oneOf("valid", "invalid", "not_checked", "not_applicable"),
        evidenceClass: oneOf("observed", "synthetic"),
        repository: () => true,
        at: instant,
        observation: () => true,
      },
      at,
    );
    closed(record["repository"], { id: count, fullName: text }, `${at}/repository`);
    const observation = record["observation"];
    const kind =
      typeof observation === "object" && observation !== null && "kind" in observation
        ? observation.kind
        : null;
    if (typeof kind !== "string" || !Object.hasOwn(OBSERVATIONS, kind)) {
      throw new EvidenceError(`${at}/observation/kind`);
    }
    const shape = OBSERVATIONS[kind as Observation["kind"]];
    closed(observation, { kind: text, ...shape }, `${at}/observation`);
    if ((record["signature"] === "not_applicable") !== (record["channel"] === "snapshot")) {
      throw new EvidenceError(`${at}/signature`);
    }
    return item as Evidence;
  });
}
