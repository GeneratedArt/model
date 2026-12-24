import {
  canonicalize,
  isPlainObject,
  structuredDigest,
  type Sha256,
} from "@generatedart/contracts";
import type { Environment, ResourceRef, Risk, Schema } from "../../core/contracts/index.ts";

export type Json = null | boolean | number | string | readonly Json[] | JsonObject;
export interface JsonObject {
  readonly [key: string]: Json;
}

/**
 * The state of one resource as an adapter reduced it: only the fields a change can affect,
 * with aliases in place of provider IDs. Null means that the resource does not exist.
 */
export type State = JsonObject | null;

export interface Observation {
  readonly state: State;
  /** Provider values that a call can ask for by name, such as version IDs. Never stored. */
  readonly outputs?: Readonly<Record<string, string>>;
  /**
   * What is wrong although the state is the expected one, such as a failed health check. It
   * stops the plan after the step, so that it can be undone. Names no provider value.
   */
  readonly problem?: string | null;
}

/** Reads for observers and planners. Everything that is not a complete answer throws. */
export interface Reader {
  readonly environment: Environment;
  /** One thing, or every item of a list. */
  read(operationId: string, target: ResourceRef, params?: JsonObject): Promise<unknown>;
  /** The alias of a provider ID, or null if it is not granted. */
  aliasOf(kind: ResourceRef["kind"], scopeAlias: string, providerId: string): string | null;
  /** The state through one of the change kind's observers. */
  observe(observer: string, target: ResourceRef): Promise<State>;
}

export type Observer = (reader: Reader, target: ResourceRef) => Promise<Observation>;

/**
 * What can be done after a step succeeded.
 * - `reversible`: the recovery step restores exactly what was observed before.
 * - `compensable`: the recovery step undoes the change, but traces or side effects remain.
 * - `inert`: it stays, but without the later steps it has no effect, such as an unused version.
 * - `forward_only`: it cannot be undone, only corrected by another change.
 * - `irreversible`: something is lost.
 */
export type Recoverability =
  "reversible" | "compensable" | "inert" | "forward_only" | "irreversible";

export interface UploadRef {
  readonly name: string;
  readonly contentType: string;
  readonly digest: Sha256;
}

/**
 * A provider call as a plan holds it. Two placeholders keep provider values out of it, and the
 * executor fills them in right before sending:
 * - `{ "$id": "zone_id", "of": ResourceRef }` is an ID from the caller's grant.
 * - `{ "$see": "versions", "of": ResourceRef, "output": "v3" }` is an output of an observer.
 */
export interface StepCall {
  readonly operationId: string;
  readonly target: ResourceRef;
  readonly params: JsonObject;
  readonly body: JsonObject;
  readonly files: readonly UploadRef[];
  /** Which observer sees the effect. */
  readonly observer: string;
  /** What the observer must see afterwards, at least. Null means that nothing is left. */
  readonly expected: State;
  readonly summary: string;
}

/** The way back is a change of its own: what it does can be worse than the step it undoes. */
export interface RecoveryCall extends StepCall {
  /** Raises the risk of undoing above that of the step and of the operation. */
  readonly risk?: Risk;
  /** What a reviewer of the undoing should know. Empty if there is nothing to say. */
  readonly notes?: readonly string[];
}

export interface StepDraft extends StepCall {
  /** Short name, unique within the plan. */
  readonly id: string;
  readonly recoverability: Recoverability;
  /** Undoes the step. Null exactly for the last three classes. */
  readonly recovery: RecoveryCall | null;
  /** Raises the risk above that of the operation. */
  readonly risk?: Risk;
}

export interface PlanDraft {
  readonly steps: readonly StepDraft[];
  readonly impact: {
    /** Resources that are not changed but feel the change. */
    readonly affects: readonly ResourceRef[];
    readonly notes: readonly string[];
    /** Null means unknown. */
    readonly quota: string | null;
    readonly cost: string | null;
  };
  /** What recovery does not bring back. */
  readonly recoveryLimits: readonly string[];
}

/** One kind of change. The lanes D2 to D5 register theirs. */
export interface ChangeKind<Spec extends JsonObject = JsonObject> {
  /** For example `queue.configure`. */
  readonly kind: string;
  readonly targetKind: ResourceRef["kind"];
  /** Closed schema of `desiredSpec`. It has no field for a secret, an ID or a URL. */
  readonly spec: Schema;
  readonly observers: Readonly<Record<string, Observer>>;
  /** The observer whose state is the baseline of the target. */
  readonly baseline: string;
  /** Works out the steps. Reads only through `reader`, and throws a `ConnectorError` to refuse. */
  plan(input: {
    readonly target: ResourceRef;
    readonly spec: Spec;
    readonly before: State;
    readonly reader: Reader;
  }): Promise<PlanDraft>;
  /**
   * What must still hold right before a step is sent and no observer sees, such as the proof of
   * a backup. Asked before the approval is used, and again before each step. Throws to refuse.
   * Not asked for a recovery.
   */
  recheck?(input: {
    readonly target: ResourceRef;
    readonly spec: Spec;
    /** The state that the step starts from, as its own observer sees it. */
    readonly state: State;
    readonly reader: Reader;
  }): Promise<void>;
}

export interface ChangeIntent {
  readonly changeKind: string;
  readonly target: ResourceRef;
  readonly desiredSpec: JsonObject;
  /** Digest of the state the requester looked at. Null if the resource did not exist. */
  readonly baselineRef: Sha256 | null;
  /** The finding or issue behind the change. Null when there is none. */
  readonly findingRef: string | null;
}

export interface Difference {
  readonly path: string;
  /** Null when there was nothing, or when the value was null. */
  readonly before: Json;
  readonly after: Json;
}

export interface PlanStep extends Omit<StepDraft, "risk"> {
  readonly changeKind: string;
  readonly risk: Risk;
  /**
   * What must hold right before the step: the observed state itself, or for a second step on
   * the same thing, the effect of the first one.
   */
  readonly before: { readonly digest: Sha256 | null } | { readonly after: string };
  readonly differences: readonly Difference[];
}

/** An immutable proposal. Any change to it is another plan and needs another approval. */
export interface Plan {
  readonly schema: "CloudflarePlan";
  readonly version: 1;
  readonly projectKey: string;
  readonly requestedBy: string;
  /** Makes two requests for the same change two plans. */
  readonly requestId: string;
  readonly environment: Environment;
  readonly intent: ChangeIntent | null;
  /** The plan this one undoes. */
  readonly recovers: string | null;
  readonly risk: Risk;
  readonly steps: readonly PlanStep[];
  readonly impact: PlanDraft["impact"];
  readonly recoveryLimits: readonly string[];
  readonly policyRevision: string;
  readonly grantRevision: string;
  readonly manifestDigest: Sha256;
  readonly evidenceClass: "synthetic" | "observed";
  readonly createdAt: string;
  /** Nothing starts after this, and the approval ends with it. */
  readonly expiresAt: string;
  readonly digest: Sha256;
}

export type PlanStatus =
  | "proposed"
  | "validated"
  | "approved"
  | "executing"
  | "verifying"
  | "succeeded"
  /** Nothing is left of it, or it was undone. */
  | "failed"
  /** The provider may or may not have made a change. */
  | "unknown"
  /** Some steps are in place and the rest will not follow. */
  | "recovery_required";

export const planDigest = (plan: Omit<Plan, "digest">): Sha256 =>
  structuredDigest("cloudflare-plan/v1", plan);

/** A name for a plan. It follows from the digest, so it names exactly one version. */
export const planRef = (digest: Sha256): string => `pln_${digest.slice(7, 39)}`;

export const stateDigest = (state: State): Sha256 | null =>
  state === null ? null : structuredDigest("cloudflare-state/v1", state);

export const isObject = (value: Json | undefined): value is JsonObject => isPlainObject(value);

/** Whether a state has at least everything that was expected. Lists must be equal. */
export function covers(state: Json | undefined, expected: Json): boolean {
  if (isObject(expected)) {
    return (
      isObject(state) && Object.entries(expected).every(([key, value]) => covers(state[key], value))
    );
  }
  return state !== undefined && canonicalize(state) === canonicalize(expected);
}

/** The fields that change, for a reviewer. */
export function differences(before: State, expected: State, path = ""): Difference[] {
  if (expected === null) return before === null ? [] : [{ path: "/", before, after: null }];
  return Object.entries(expected).flatMap(([key, after]) => {
    const at = `${path}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;
    const old = before?.[key];
    if (isObject(after) && (old === undefined || isObject(old))) {
      return differences(old ?? {}, after, at);
    }
    return covers(old, after) ? [] : [{ path: at, before: old ?? null, after }];
  });
}
