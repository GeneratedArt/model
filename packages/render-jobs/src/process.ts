import { digestOf, sha256 } from "@generatedart/security-policy";
import {
  assessCapture,
  objectMetadata,
  type Assessment,
  type CaptureStatus,
  type RenderEvidence,
  type StoredObject,
} from "./assess.ts";
import { diagnose, editionId, jobId, outputKey, type JobProblem, type RenderJob } from "./job.ts";

export interface ObjectStore {
  /** Must not replace an existing object. Returns false when the key is taken. */
  putIfAbsent(key: string, object: StoredObject): Promise<boolean>;
  get(key: string): Promise<StoredObject | null>;
}
export interface EditionIndex {
  /** Sets the image pointer and returns the number of rows that changed. */
  setImage(editionId: string, key: string): Promise<number>;
  image(editionId: string): Promise<string | null>;
}
export interface Renderer {
  render(job: RenderJob, signal: AbortSignal): Promise<RenderEvidence>;
}
export interface Ledger {
  /** One worker holds a job at a time. */
  claim(jobId: string): boolean;
  release(jobId: string): void;
  /** Evidence kept between attempts, so a retry can continue after the render. */
  evidence(jobId: string): RenderEvidence | null;
  keepEvidence(jobId: string, evidence: RenderEvidence): void;
}

export class MemoryLedger implements Ledger {
  readonly #held = new Set<string>();
  readonly #evidence = new Map<string, RenderEvidence>();
  claim(id: string) {
    if (this.#held.has(id)) return false;
    this.#held.add(id);
    return true;
  }
  release(id: string) {
    this.#held.delete(id);
  }
  evidence(id: string) {
    return this.#evidence.get(id) ?? null;
  }
  keepEvidence(id: string, evidence: RenderEvidence) {
    this.#evidence.set(id, evidence);
  }
}

export interface Dependencies {
  store: ObjectStore;
  index: EditionIndex;
  renderer: Renderer;
  ledger: Ledger;
  /** Resolves after the render deadline. Injected, so tests need no real time. */
  deadline: (signal: AbortSignal) => Promise<void>;
  maxAttempts: number;
}

export interface Delivery {
  message: unknown;
  attempt: number;
  cancel?: AbortSignal;
}

/** Two separate facts: what happened to the message, and what is known about the image. */
export interface JobReport {
  schema: "generatedart.render-report/v1";
  jobId: string | null;
  delivery: "acknowledged" | "retry" | "dead-letter";
  capture: CaptureStatus;
  reasons: string[];
  problems: JobProblem[];
  /** True when an earlier delivery already produced the verified object. */
  duplicate: boolean;
  attempt: number;
  objectKey: string | null;
  imageDigest: string | null;
  digest: string;
}

/** True only for a verified capture. An acknowledged message is not enough. */
export const isComplete = (r: JobReport): boolean => r.capture === "verified";

export async function processDelivery(d: Delivery, deps: Dependencies): Promise<JobReport> {
  const report = (
    delivery: JobReport["delivery"],
    capture: CaptureStatus,
    reasons: string[],
    over: Partial<JobReport> = {},
  ): JobReport => {
    const body = {
      schema: "generatedart.render-report/v1" as const,
      jobId: null,
      problems: [],
      duplicate: false,
      attempt: d.attempt,
      objectKey: null,
      imageDigest: null,
      ...over,
      delivery,
      capture,
      reasons,
    };
    return { ...body, digest: digestOf(body) };
  };

  // Another attempt cannot repair a bad message, so it goes straight to review.
  const problems = diagnose(d.message);
  if (problems.length > 0) return report("dead-letter", "failed", ["INVALID_JOB"], { problems });
  const job = d.message as RenderJob;
  const id = jobId(job);
  const key = outputKey(job);
  const again = d.attempt < deps.maxAttempts ? "retry" : "dead-letter";

  if (!deps.ledger.claim(id)) return report(again, "missing", ["IN_PROGRESS"], { jobId: id });
  try {
    const settle = (a: Assessment, render: RenderEvidence | null, duplicate = false) =>
      report(
        a.status === "verified" ? "acknowledged" : a.status === "cancelled" ? "dead-letter" : again,
        a.status,
        a.reasons,
        {
          jobId: id,
          duplicate,
          objectKey: a.status === "verified" ? key : null,
          imageDigest: a.status === "verified" && render?.image ? sha256(render.image) : null,
        },
      );
    const gather = async (render: RenderEvidence | null) =>
      assessCapture({
        job,
        render,
        stored: await deps.store.get(key),
        indexed: job.edition ? await deps.index.image(editionId(job.edition)) : null,
      });

    // A repeat is checked against the store and the index again, not assumed.
    let render = deps.ledger.evidence(id);
    if (render) {
      const before = await gather(render);
      if (before.status === "verified") return settle(before, render, true);
    }
    if (d.cancel?.aborted) return settle({ status: "cancelled", reasons: ["CANCELLED"] }, null);
    if (!render) {
      render = await renderWithin(job, d.cancel, deps);
      // Everything about the render itself must hold before anything is stored.
      const image = render.image;
      const alone = assessCapture({
        job,
        render,
        stored: image && { bytes: image, metadata: objectMetadata(job, image) },
        indexed: job.edition ? key : null,
      });
      if (alone.status !== "verified") return settle(alone, render);
      deps.ledger.keepEvidence(id, render);
    }
    if (render.image) {
      const metadata = objectMetadata(job, render.image);
      await deps.store.putIfAbsent(key, { bytes: render.image, metadata });
    }
    // The pointer is written only after the object has been read back intact.
    const stored = await deps.store.get(key);
    const objectOnly = assessCapture({ job, render, stored, indexed: job.edition ? key : null });
    if (objectOnly.status !== "verified") return settle(objectOnly, render);
    if (job.edition) await deps.index.setImage(editionId(job.edition), key);
    return settle(await gather(render), render);
  } catch {
    // Storage or index failed at an unknown point. The next attempt reads both again.
    return report(again, "unverified", ["DEPENDENCY_ERROR"], { jobId: id });
  } finally {
    deps.ledger.release(id);
  }
}

const ended = (outcome: RenderEvidence["outcome"]): RenderEvidence => ({
  outcome,
  pageStatus: null,
  readiness: null,
  tokenHash: null,
  bundleDigest: null,
  image: null,
});

/** The deadline and cancellation hold even if the renderer never answers. */
async function renderWithin(
  job: RenderJob,
  cancel: AbortSignal | undefined,
  deps: Dependencies,
): Promise<RenderEvidence> {
  const stop = new AbortController();
  let onCancel: () => void = () => undefined;
  try {
    return await Promise.race([
      deps.renderer.render(job, stop.signal).catch(() => ended("unavailable")),
      deps.deadline(stop.signal).then(() => ended("timed-out")),
      new Promise<RenderEvidence>((resolve) => {
        onCancel = () => {
          resolve(ended("cancelled"));
        };
        cancel?.addEventListener("abort", onCancel, { once: true });
      }),
    ]);
  } finally {
    cancel?.removeEventListener("abort", onCancel);
    stop.abort();
  }
}
