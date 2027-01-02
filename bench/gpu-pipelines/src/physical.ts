import { structuredDigest } from "../../../packages/contracts/src/index.ts";
import {
  runAdmitted,
  type AdmissionClock,
  type DeviceAdmission,
  type Lease,
  type SupervisedExecution,
} from "../../../packages/device-admission/src/index.ts";
import { adapterClass, type BrowserLab } from "../../browser/src/index.ts";
import { MIN_FRAMES, percentile, summarize } from "../../shaders/src/timing.ts";
import { deviceFixturePlan, inspectDevice, type Graphics } from "./browser.ts";
import { comparePassReadback, reference } from "./fixtures.ts";

export type PhysicalBackend = Graphics | "metal" | "vulkan" | "cuda";

export interface PhysicalTarget {
  readonly backend: PhysicalBackend;
  readonly pool: string;
  readonly memoryKind: "unified" | "discrete";
  readonly epoch: number;
  readonly adapter: string;
  readonly deviceDigest: string;
  readonly driverDigest: string;
  readonly runtimeDigest: string;
  /** Reviewed overhead above the known allocations, including the driver and worker. */
  readonly driverReserveBytes: number;
}

const BACKENDS = ["webgl2", "webgpu", "metal", "vulkan", "cuda"];
const RESOLUTIONS = [
  [32, 24],
  [64, 48],
  [128, 96],
] as const;
const WORKLOADS = ["blur", "feedback"] as const;
const SHA = /^sha256:[0-9a-f]{64}$/u;
const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,47}$/u;
const SOFTWARE =
  /swiftshader|lavapipe|llvmpipe|softpipe|software|basic render|warp|virtual|virgl|emulat/i;
const budgetMs = 120_000;
const count = MIN_FRAMES + 1;

function validTarget(target: PhysicalTarget): boolean {
  return (
    BACKENDS.includes(target.backend) &&
    ID.test(target.pool) &&
    ["unified", "discrete"].includes(target.memoryKind) &&
    Number.isSafeInteger(target.epoch) &&
    target.epoch >= 0 &&
    typeof target.adapter === "string" &&
    target.adapter.trim().length > 0 &&
    target.adapter.length <= 256 &&
    !SOFTWARE.test(target.adapter) &&
    ((target.backend !== "webgl2" && target.backend !== "webgpu") ||
      adapterClass(target.adapter) === "hardware") &&
    [target.deviceDigest, target.driverDigest, target.runtimeDigest].every((digest) =>
      SHA.test(digest),
    ) &&
    Number.isSafeInteger(target.driverReserveBytes) &&
    target.driverReserveBytes > 0 &&
    target.driverReserveBytes <= 16 * 1024 ** 3
  );
}

/** Produces the exact material an operator may independently approve. This does not open a device. */
export function physicalPlan(target: PhysicalTarget, runId: string, revision: string) {
  if (!validTarget(target) || !ID.test(runId) || !/^[0-9a-f]{40}$/u.test(revision))
    throw new Error("physical_profile_unapproved");
  const bound = Object.freeze({ ...target });
  return Object.freeze(
    RESOLUTIONS.flatMap(([width, height]) =>
      WORKLOADS.map((name) => {
        // The integer oracle and workloads are common to independently supplied native readers.
        const browserPath = bound.backend === "webgl2" ? "webgl2" : "webgpu";
        const plan = deviceFixturePlan(name, width, height, browserPath, undefined, true);
        const seed = 17;
        const expected = reference(plan.pipeline, seed);
        const compiled = comparePassReadback(
          expected,
          expected.map(({ id, values }) => ({
            id,
            values: Array.from(values),
          })),
        );
        if (compiled.status !== "compared") throw new Error("physical_oracle_invalid");
        const browser = bound.backend === "webgl2" || bound.backend === "webgpu";
        const fields = {
          schema: "generatedart.physical-gpu-cell/v1",
          revision,
          target: bound,
          jobId: `${runId}-${width}x${height}-${name}`,
          name,
          width,
          height,
          seed,
          frame: 0,
          benchmarkPlan: plan.layout.digest,
          shaderRevision: browser ? plan.shaderRevision : bound.runtimeDigest,
          harnessDigest: browser ? plan.harnessDigest : bound.runtimeDigest,
          applicationBytes: plan.bytes + plan.timestampLimit,
          reservationBytes: plan.bytes + plan.timestampLimit + bound.driverReserveBytes,
          budgetMs,
          count,
          precision: "u32",
          expected: Object.freeze(
            compiled.passes.map(({ id, digest }) => Object.freeze({ id, digest })),
          ),
        } as const;
        return Object.freeze({
          ...fields,
          digest: structuredDigest("physical-gpu/v1/request", fields),
        });
      }),
    ),
  );
}

export type PhysicalRequest = ReturnType<typeof physicalPlan>[number];

export interface Sample {
  readonly adapter: string;
  readonly fallback: boolean | null;
  readonly precision: "u32";
  readonly wallMs: number;
  readonly deviceNs: number | null;
  readonly bytes: number;
  readonly passes: readonly { readonly id: string; readonly digest: string }[];
}

export interface PhysicalObservation {
  /** Supplied by the independent host supervisor, never by a browser page. */
  readonly evidenceClass: "observed" | "synthetic";
  readonly requestDigest: string;
  readonly deviceDigest: string;
  readonly driverDigest: string;
  readonly runtimeDigest: string;
  readonly peakDeviceBytes: number | null;
  readonly samples: readonly Sample[];
}

export interface PhysicalSupervisor {
  /** Checks the current exact-revision device, fixture, budget and execution approval. */
  approved(request: PhysicalRequest): boolean;
  /** An independently supervised #23 browser or approved native fixture worker. */
  run(
    request: PhysicalRequest,
    lease: Lease,
    signal: AbortSignal,
  ): Promise<SupervisedExecution<PhysicalObservation>>;
}

/** Run only from a supervisor-controlled browser profile. Timing and allocation here are application observations. */
export async function collectBrowserSamples(
  lab: BrowserLab,
  request: PhysicalRequest,
  signal: AbortSignal,
) {
  const { backend, adapter } = request.target;
  if (backend !== "webgl2" && backend !== "webgpu") throw new Error("browser_backend_required");
  const suffix = `-${request.width}x${request.height}-${request.name}`;
  if (!request.jobId.endsWith(suffix)) throw new Error("physical_request_shape");
  const canonical = physicalPlan(
    request.target,
    request.jobId.slice(0, -suffix.length),
    request.revision,
  ).find(({ jobId }) => jobId === request.jobId);
  const { digest, ...provided } = request;
  if (
    !canonical ||
    canonical.digest !== digest ||
    canonical.digest !== structuredDigest("physical-gpu/v1/request", provided)
  )
    throw new Error("physical_request_shape");
  const samples: Sample[] = [];
  for (let i = 0; i < canonical.count; i++) {
    signal.throwIfAborted();
    const seen = await inspectDevice(
      lab,
      request.name,
      request.width,
      request.height,
      request.seed,
      request.applicationBytes,
      backend,
      { adapter, timing: true },
    );
    if (
      seen.status !== "ran" ||
      seen.liveInputs.length > 0 ||
      seen.shaderRevision !== request.shaderRevision ||
      seen.harnessDigest !== request.harnessDigest
    )
      throw new Error("browser_fixture_refused");
    samples.push({
      adapter,
      fallback: seen.fallback,
      precision: seen.precision,
      wallMs: seen.elapsedMs,
      deviceNs: seen.deviceTime,
      bytes: seen.resourceBytes,
      passes: seen.comparison.passes,
    });
    if (seen.divergence !== null) break;
  }
  signal.throwIfAborted();
  return samples;
}

function timing(samples: readonly Sample[]) {
  const [cold, ...repeat] = samples;
  const device = repeat.flatMap(({ deviceNs }) => (deviceNs === null ? [] : [deviceNs]));
  const wall = summarize(repeat.map(({ wallMs }) => wallMs));
  const steadyDevice =
    device.length === MIN_FRAMES
      ? { count: device.length, p50Ns: percentile(device, 0.5), p95Ns: percentile(device, 0.95) }
      : null;
  return {
    coldWallMs: cold?.wallMs ?? null,
    repeatedWall: wall,
    repeatedDevice: steadyDevice,
    repetitionsPerSecondAtMedian:
      wall.status === "measured" && wall.p50Ms > 0 ? 1_000 / wall.p50Ms : null,
  };
}

function assess(request: PhysicalRequest, measured: PhysicalObservation) {
  const fail = (reason: string) => ({ status: "refused" as const, reason });
  if (measured.evidenceClass !== "observed" && (measured.evidenceClass as unknown) !== "synthetic")
    return fail("unknown_evidence_origin");
  if (
    measured.requestDigest !== request.digest ||
    measured.deviceDigest !== request.target.deviceDigest ||
    measured.driverDigest !== request.target.driverDigest ||
    measured.runtimeDigest !== request.target.runtimeDigest
  )
    return fail("physical_identity_changed");
  if (
    measured.peakDeviceBytes !== null &&
    (!Number.isSafeInteger(measured.peakDeviceBytes) ||
      measured.peakDeviceBytes <= 0 ||
      measured.peakDeviceBytes > request.reservationBytes)
  )
    return fail("device_memory_outside_reservation");
  if (measured.samples.length === 0 || measured.samples.length > count)
    return fail("invalid_sample_count");
  for (const [sampleIndex, sample] of measured.samples.entries()) {
    if (
      sample.fallback === true ||
      sample.adapter !== request.target.adapter ||
      SOFTWARE.test(sample.adapter)
    )
      return fail("physical_adapter_unverified");
    if (
      (sample.precision as unknown) !== "u32" ||
      !Number.isFinite(sample.wallMs) ||
      sample.wallMs < 0 ||
      sample.wallMs > request.budgetMs ||
      !Number.isSafeInteger(sample.bytes) ||
      sample.bytes <= 0 ||
      sample.bytes > request.applicationBytes ||
      (sample.deviceNs !== null &&
        (!Number.isSafeInteger(sample.deviceNs) || sample.deviceNs <= 0)) ||
      (sample.fallback !== null && (sample.fallback as unknown) !== false)
    )
      return fail("invalid_sample_measurement");
    const wrong = request.expected.find(
      ({ id, digest }, i) => sample.passes[i]?.id !== id || sample.passes[i].digest !== digest,
    );
    if (wrong || sample.passes.length !== request.expected.length) {
      return {
        status: "mismatch" as const,
        reason: "cpu_oracle_mismatch",
        firstDivergence: { sampleIndex, pass: wrong?.id ?? null },
      };
    }
  }
  if (measured.samples.length !== count) return fail("incomplete_sample_count");
  const times = timing(measured.samples);
  return {
    status: measured.evidenceClass === "synthetic" ? ("fixture" as const) : ("observed" as const),
    evidenceClass: measured.evidenceClass,
    ...times,
    peakDeviceBytes: measured.peakDeviceBytes,
    measurementComplete:
      times.repeatedWall.status === "measured" &&
      times.repeatedDevice !== null &&
      measured.peakDeviceBytes !== null,
  };
}

export async function qualifyPhysicalMatrix(
  broker: DeviceAdmission,
  clock: AdmissionClock,
  target: PhysicalTarget | null,
  runId: string,
  revision: string,
  supervisor: PhysicalSupervisor | null,
  signal: AbortSignal,
) {
  const physicalGpuQualified = false;
  if (!target || !supervisor)
    return {
      status: "not_run" as const,
      reason: "approved_physical_supervisor_missing",
      physicalGpuQualified,
      cells: [],
    };
  const requests = physicalPlan(target, runId, revision);
  const approved = (request: PhysicalRequest) => {
    try {
      return (supervisor.approved(request) as unknown) === true;
    } catch {
      return false;
    }
  };
  const cells = [];
  for (const request of requests) {
    if (signal.aborted) break;
    const refused = (reason: string) => ({ status: "refused" as const, reason });
    let outcome;
    if (!approved(request)) outcome = refused("physical_approval_missing");
    else {
      const stop = new AbortController();
      const cancelTimer = clock.after(budgetMs, () => {
        stop.abort();
      });
      const running = AbortSignal.any([signal, stop.signal]);
      const revocation = { withdrawn: false };
      try {
        const admitted = await runAdmitted(
          broker,
          {
            deviceId: request.target.pool,
            jobId: request.jobId,
            epoch: request.target.epoch,
            kind: request.target.memoryKind,
            modelDigest: null,
            residentIdentity: null,
            residentBytes: 0,
            renderReserveBytes: 0,
            peakAdditionalBytes: request.reservationBytes,
            deadlineMs: clock.now() + budgetMs,
          },
          running,
          async (lease) => {
            if (!approved(request)) return { value: null, teardown: "confirmed_stopped" as const };
            let clear: () => void;
            const check = () => {
              if (running.aborted) return;
              if (!approved(request)) {
                revocation.withdrawn = true;
                stop.abort();
              } else clear = clock.after(250, check);
            };
            clear = clock.after(250, check);
            try {
              return await supervisor.run(request, lease, running);
            } finally {
              clear();
            }
          },
        );
        if (admitted.status === "refused")
          outcome = refused(revocation.withdrawn ? "physical_approval_withdrawn" : admitted.reason);
        else if (admitted.teardown !== "confirmed_stopped")
          outcome = refused("teardown_unconfirmed");
        else if (!admitted.value || !approved(request))
          outcome = refused("physical_approval_withdrawn");
        else outcome = assess(request, admitted.value);
      } catch {
        // The shared broker retains an uncertain lease when launch throws.
        outcome = refused("physical_supervisor_failed");
      } finally {
        cancelTimer();
      }
    }
    cells.push({
      requestDigest: request.digest,
      width: request.width,
      height: request.height,
      name: request.name,
      outcome,
    });
    if (outcome.status !== "observed" && outcome.status !== "fixture") break;
  }
  const status = signal.aborted
    ? ("cancelled" as const)
    : cells.length === requests.length &&
        cells.every(({ outcome }) => outcome.status === "observed" && outcome.measurementComplete)
      ? ("awaiting_independent_review" as const)
      : ("incomplete" as const);
  return { status, physicalGpuQualified, cells };
}
