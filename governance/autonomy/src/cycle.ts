import {
  evaluateFixturePatch,
  type FixturePatch,
} from "../../../apps/feature-builder/src/index.ts";
import {
  structuredDigest,
  validateRecord,
  type Receipt,
} from "../../../packages/contracts/src/index.ts";
import { operationsFor, SessionStop, type Stage, type StageIdentity } from "./index.ts";

type Feature = FixturePatch["feature"];
const FEATURES: readonly Feature[] = ["preview-field", "queue-recovery"];
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const REVISION = /^[0-9a-f]{40}$/;
const bounded = (value: number, min: number, max: number) =>
  Number.isSafeInteger(value) && value >= min && value <= max;

export interface CycleGrant {
  readonly schema: "generatedart.learning-cycle/v1";
  readonly approval: string;
  readonly identity: StageIdentity;
  readonly stage: Stage;
  readonly expiresAt: number;
  readonly features: readonly Feature[];
  readonly maxInFlight: number;
  readonly maxAttempts: number;
  readonly stopAfterFailures: number;
  readonly recoveryOf: string | null;
}

interface CycleHost {
  readonly now: () => number;
  /** Resolve the exact owner grant with current stage, policy, scope and runtime. */
  readonly current: (grantDigest: string) => boolean;
  readonly observed: (receipt: Receipt) => boolean;
  /** Return exact claim digests from the purpose-checked memory for this observation. */
  readonly retrieve: (receipt: Receipt) => readonly string[];
  readonly ledger: {
    readonly activate: (grant: string, recovery: string | null) => boolean;
    readonly persist: (checkpoint: CycleCheckpoint) => void;
  };
}

type StopReason =
  "emergency" | "stale-grant" | "scope-violation" | "repeated-failure" | "checkpoint-unavailable";
type Refusal = StopReason | "invalid-observation" | "retrieval-unavailable" | "quota" | "replayed";

export interface CycleCheckpoint {
  readonly schema: "generatedart.learning-checkpoint/v1";
  readonly grant: string;
  readonly identity: StageIdentity;
  readonly stage: Stage;
  readonly features: readonly Feature[];
  readonly maxInFlight: number;
  readonly maxAttempts: number;
  readonly stopAfterFailures: number;
  readonly attempts: number;
  readonly inFlight: number;
  readonly seen: readonly string[];
  readonly stopped: StopReason | null;
  readonly digest: string;
}

function validGrant(grant: CycleGrant): boolean {
  const { identity } = grant;
  return (
    (grant.schema as unknown) === "generatedart.learning-cycle/v1" &&
    DIGEST.test(grant.approval) &&
    REVISION.test(identity.head) &&
    DIGEST.test(identity.model) &&
    DIGEST.test(identity.policy) &&
    bounded(identity.generation, 1, Number.MAX_SAFE_INTEGER) &&
    operationsFor(grant.stage, true).includes("run-isolated") &&
    bounded(grant.expiresAt, 1, Number.MAX_SAFE_INTEGER) &&
    grant.features.length > 0 &&
    grant.features.every((feature) => FEATURES.includes(feature)) &&
    new Set(grant.features).size === grant.features.length &&
    bounded(grant.maxInFlight, 1, 100) &&
    bounded(grant.maxAttempts, grant.maxInFlight, 500) &&
    bounded(grant.stopAfterFailures, 1, grant.maxAttempts) &&
    (grant.recoveryOf === null || DIGEST.test(grant.recoveryOf))
  );
}

const checkpointDigest = (body: Omit<CycleCheckpoint, "digest">) =>
  structuredDigest("learning-cycle-checkpoint/v1", body);

function recover(grant: CycleGrant, checkpoint: CycleCheckpoint, trusted: string) {
  const { digest, ...body } = checkpoint;
  if (
    grant.recoveryOf !== trusted ||
    trusted !== digest ||
    checkpointDigest(body) !== digest ||
    (checkpoint.schema as unknown) !== "generatedart.learning-checkpoint/v1" ||
    checkpoint.stopped === null ||
    checkpoint.inFlight !== 0 ||
    grant.stage > checkpoint.stage ||
    grant.maxInFlight > checkpoint.maxInFlight ||
    grant.maxAttempts > checkpoint.maxAttempts ||
    grant.stopAfterFailures > checkpoint.stopAfterFailures ||
    grant.identity.head !== checkpoint.identity.head ||
    !grant.features.every((feature) => checkpoint.features.includes(feature)) ||
    !bounded(checkpoint.attempts, 0, grant.maxAttempts) ||
    checkpoint.seen.length !== checkpoint.attempts ||
    new Set(checkpoint.seen).size !== checkpoint.attempts ||
    !checkpoint.seen.every((attempt) => DIGEST.test(attempt))
  )
    throw new Error(
      "recovery needs a trusted, settled checkpoint and an owner grant within its scope",
    );
}

const denied = (reason: Refusal) => ({ state: "blocked", reason }) as const;

/**
 * One synthetic session. The only execution port is the existing data-only fixture evaluator.
 * The session can produce review packets. The independent reviewer and memory are separate.
 */
export class LearningCycle {
  readonly #grant: CycleGrant;
  readonly #host: CycleHost;
  readonly #grantDigest: string;
  readonly #cancel = new SessionStop();
  readonly #seen = new Set<string>();
  #running = 0;
  #failures = 0;
  #stopped: StopReason | null = null;

  constructor(
    grant: CycleGrant,
    host: CycleHost,
    recovery?: { readonly checkpoint: CycleCheckpoint; readonly trustedDigest: string },
  ) {
    this.#grant = structuredClone(grant);
    this.#host = host;
    if (!validGrant(this.#grant)) throw new Error("invalid learning cycle grant");
    this.#grantDigest = structuredDigest("learning-cycle-grant/v1", this.#grant);
    if (!this.#standing()) throw new Error("learning cycle grant is not current");
    if (recovery) {
      recover(this.#grant, recovery.checkpoint, recovery.trustedDigest);
      for (const digest of recovery.checkpoint.seen) this.#seen.add(digest);
    } else if (grant.recoveryOf !== null) {
      throw new Error("recovery checkpoint is missing");
    }
    if (
      (host.ledger.activate(this.#grantDigest, this.#grant.recoveryOf) as unknown) !== true ||
      !this.#persist()
    )
      throw new Error("cycle grant or recovery was already used, or storage is unavailable");
  }

  #standing(): boolean {
    try {
      const now = this.#host.now();
      return (
        bounded(now, 0, this.#grant.expiresAt - 1) &&
        (this.#host.current(this.#grantDigest) as unknown) === true
      );
    } catch {
      return false;
    }
  }

  checkpoint(): CycleCheckpoint {
    const body = {
      schema: "generatedart.learning-checkpoint/v1",
      grant: this.#grantDigest,
      identity: { ...this.#grant.identity },
      stage: this.#grant.stage,
      features: [...this.#grant.features],
      maxInFlight: this.#grant.maxInFlight,
      maxAttempts: this.#grant.maxAttempts,
      stopAfterFailures: this.#grant.stopAfterFailures,
      attempts: this.#seen.size,
      inFlight: this.#running,
      seen: [...this.#seen].sort(),
      stopped: this.#stopped,
    } as const;
    return { ...body, digest: checkpointDigest(body) };
  }

  #persist(): boolean {
    try {
      this.#host.ledger.persist(this.checkpoint());
      return true;
    } catch {
      return false;
    }
  }

  #stop(reason: StopReason) {
    this.#stopped ??= reason;
    this.#cancel.freeze(() => this.#persist());
    return denied(this.#stopped);
  }

  shutdown(): void {
    this.#stop("emergency");
  }

  reconcile(): boolean {
    if (this.#stopped !== null) return false;
    if (this.#standing()) return true;
    this.#stop("stale-grant");
    return false;
  }

  async evaluate(observation: Receipt, proposal: FixturePatch) {
    if (!this.reconcile()) return denied(this.#stopped ?? "stale-grant");
    let receipt: Receipt;
    try {
      const record = validateRecord(observation);
      if (
        record.schema !== "Receipt" ||
        record.subject.repository !== "GeneratedArt/model" ||
        record.subject.revision !== this.#grant.identity.head ||
        record.outcome !== "fail" ||
        (this.#host.observed(record) as unknown) !== true
      )
        return denied("invalid-observation");
      receipt = record;
    } catch {
      return denied("invalid-observation");
    }
    let candidate: FixturePatch;
    let subject: string;
    try {
      candidate = structuredClone(proposal);
      const encoded = JSON.stringify(candidate);
      if (
        (candidate.repository as unknown) !== "GeneratedArt/model" ||
        candidate.base !== this.#grant.identity.head ||
        !this.#grant.features.includes(candidate.feature) ||
        Buffer.byteLength(encoded) > 4096 ||
        Object.keys(candidate).sort().join() !== "base,changes,feature,repository,schema"
      )
        return this.#stop("scope-violation");
      subject = structuredDigest("learning-cycle-attempt/v1", {
        observation: receipt.digest,
        candidate,
      });
    } catch {
      return this.#stop("scope-violation");
    }
    if (this.#seen.has(subject)) return denied("replayed");
    if (this.#running >= this.#grant.maxInFlight || this.#seen.size >= this.#grant.maxAttempts)
      return denied("quota");
    let lessons: readonly string[];
    try {
      lessons = [...new Set(this.#host.retrieve(receipt))];
      if (lessons.length > 20 || !lessons.every((digest) => DIGEST.test(digest)))
        return denied("retrieval-unavailable");
    } catch {
      return denied("retrieval-unavailable");
    }
    if (!this.reconcile()) return denied(this.#stopped ?? "stale-grant");
    this.#seen.add(subject);
    this.#running++;
    const reserved = this.#persist();
    let evaluated: Awaited<ReturnType<typeof evaluateFixturePatch>> | null = null;
    try {
      if (reserved && this.reconcile())
        evaluated = await evaluateFixturePatch(
          candidate,
          this.#grant.identity.head,
          this.#cancel.signal,
        );
    } catch {
      evaluated = null;
    } finally {
      this.#running--;
    }
    if (!reserved) return this.#stop("checkpoint-unavailable");
    if (!this.reconcile()) {
      this.#persist();
      return denied(this.#stopped ?? "stale-grant");
    }
    if (evaluated?.status === "refused" && evaluated.reason === "patch-boundary")
      return this.#stop("scope-violation");
    if (evaluated?.status !== "evaluated" || evaluated.packet.state !== "ready") {
      this.#failures++;
      if (this.#failures >= this.#grant.stopAfterFailures) return this.#stop("repeated-failure");
      if (!this.#persist()) return this.#stop("checkpoint-unavailable");
      return { state: "evaluation-failed", evidenceClass: "synthetic", subject } as const;
    }
    this.#failures = 0;
    if (!this.#persist()) return this.#stop("checkpoint-unavailable");
    if (!this.reconcile()) return denied(this.#stopped ?? "stale-grant");
    return {
      state: "awaiting-review",
      evidenceClass: "synthetic",
      grant: this.#grantDigest,
      subject,
      observation: receipt.digest,
      lessons,
      packet: evaluated.packet,
    } as const;
  }
}
