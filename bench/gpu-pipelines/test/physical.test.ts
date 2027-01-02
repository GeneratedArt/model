import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "../../../packages/contracts/src/index.ts";
import {
  DeviceAdmission,
  type AdmissionClock,
  type Demand,
  type HeldLease,
} from "../../../packages/device-admission/src/index.ts";
import { deviceFixturePlan } from "../src/browser.ts";
import {
  physicalPlan,
  qualifyPhysicalMatrix,
  type PhysicalObservation,
  type PhysicalRequest,
  type PhysicalTarget,
} from "../src/physical.ts";

const target: PhysicalTarget = {
  backend: "webgpu",
  pool: "test-pool",
  epoch: 2,
  memoryKind: "unified",
  adapter: "Intel synthetic test adapter",
  deviceDigest: sha256("fixture device"),
  driverDigest: sha256("fixture driver"),
  runtimeDigest: sha256("fixture runtime"),
  driverReserveBytes: 200_000,
};
const revision = "abcd".repeat(10);
const clock = {
  now: () => 10,
  after: () => () => undefined,
};
function broker(allocatableBytes = 1_000_000) {
  const leases = new Map<string, HeldLease>();
  const result = new DeviceAdmission({
    clock,
    leases,
    maxSampleAgeMs: 100,
    maxQueuedPerDevice: 2,
    sample: (deviceId) =>
      deviceId === target.pool
        ? { kind: "unified", epoch: target.epoch, sampledAtMs: 10, allocatableBytes }
        : null,
  });
  return { result, leases };
}
function observation(request: PhysicalRequest): PhysicalObservation {
  return {
    evidenceClass: "synthetic",
    requestDigest: request.digest,
    deviceDigest: request.target.deviceDigest,
    driverDigest: request.target.driverDigest,
    runtimeDigest: request.target.runtimeDigest,
    peakDeviceBytes: request.reservationBytes - 8,
    samples: Array.from({ length: request.count }, () => ({
      adapter: request.target.adapter,
      fallback: false,
      precision: "u32",
      deviceNs: null,
      wallMs: 12,
      bytes: request.applicationBytes,
      passes: request.expected,
    })),
  };
}

test("all three resolutions and both workloads bind device, driver, runtime, pass and budget", () => {
  const baseline = physicalPlan(target, "run", revision);
  assert.equal(baseline.length, 6);
  assert.equal(new Set(baseline.map((job) => job.digest)).size, 6);
  assert.equal(new Set(baseline.map((job) => job.width)).size, 3);
  assert.equal(new Set(baseline.map((job) => job.name)).size, 2);
  assert.notEqual(
    physicalPlan({ ...target, epoch: 3 }, "run", revision)[0]?.digest,
    baseline[0]?.digest,
  );
  for (const adapter of ["Mesa llvmpipe Intel", "ANGLE (Google, Vulkan SwiftShader)", "lavapipe"]) {
    assert.throws(
      () => physicalPlan({ ...target, adapter }, "run", revision),
      /physical_profile_unapproved/u,
    );
  }
  assert.throws(
    () => deviceFixturePlan("blur", 11, 7, "webgpu", 1572, true),
    /browser_allocation_budget/u,
  );
  assert.equal(deviceFixturePlan("blur", 11, 7, "webgpu", 1636, true).timestampLimit, 64);
});

test("shared admission waits for inference and keeps the render lease until teardown", async () => {
  const { result: admission, leases } = broker();
  const controller = new AbortController();
  const inference: Demand = {
    deviceId: target.pool,
    jobId: "inference",
    kind: "unified",
    epoch: target.epoch,
    modelDigest: null,
    residentIdentity: null,
    residentBytes: 0,
    renderReserveBytes: 0,
    peakAdditionalBytes: 950_000,
    deadlineMs: 1000,
  };
  const existing = admission.reserve(inference);
  assert.equal(existing.status, "granted");
  let ran = 0;
  const pending = qualifyPhysicalMatrix(
    admission,
    clock,
    target,
    "run",
    revision,
    {
      approved: () => true,
      async run(request, lease) {
        ran++;
        assert.equal(leases.get(request.jobId)?.lease, lease);
        assert.equal(
          leases.get(request.jobId)?.demand.peakAdditionalBytes,
          request.reservationBytes,
        );
        return { value: observation(request), teardown: "confirmed_stopped" };
      },
    },
    controller.signal,
  );
  assert.equal(ran, 0);
  admission.release(existing.lease, "confirmed_stopped");
  const report = await pending;
  assert.equal(ran, 6);
  assert.equal(leases.size, 0);
  assert.equal(report.status, "incomplete");
  assert.equal(report.physicalGpuQualified, false);
  assert.equal(report.cells[0]?.outcome.status, "fixture");
  assert.equal(report.cells[0].outcome.repeatedDevice, null);
});

test("absence, withdrawal, divergent output and unconfirmed cleanup cannot qualify a device", async () => {
  const { result: admission, leases } = broker();
  const signal = new AbortController().signal;
  assert.equal(
    (await qualifyPhysicalMatrix(admission, clock, null, "run", revision, null, signal)).status,
    "not_run",
  );
  let allowed = true;
  const withdrawn = await qualifyPhysicalMatrix(
    admission,
    clock,
    target,
    "withdrawn",
    revision,
    {
      approved: () => allowed,
      async run(request) {
        allowed = false;
        return { value: observation(request), teardown: "confirmed_stopped" };
      },
    },
    signal,
  );
  assert.deepEqual(withdrawn.cells[0]?.outcome, {
    status: "refused",
    reason: "physical_approval_withdrawn",
  });

  const drift = await qualifyPhysicalMatrix(
    admission,
    clock,
    target,
    "drift",
    revision,
    {
      approved: () => true,
      async run(request) {
        const fixture = observation(request);
        const samples = fixture.samples.map((sample) => ({
          ...sample,
          passes: [{ id: "blur-x", digest: sha256("bad output") }, ...sample.passes.slice(1)],
        }));
        return { value: { ...fixture, samples }, teardown: "confirmed_stopped" };
      },
    },
    signal,
  );
  assert.deepEqual(drift.cells[0]?.outcome, {
    status: "mismatch",
    reason: "cpu_oracle_mismatch",
    firstDivergence: { sampleIndex: 0, pass: "blur-x" },
  });

  const cleanup = await qualifyPhysicalMatrix(
    admission,
    clock,
    target,
    "cleanup",
    revision,
    {
      approved: () => true,
      async run(request) {
        return { value: observation(request), teardown: "unconfirmed" };
      },
    },
    signal,
  );
  assert.deepEqual(cleanup.cells[0]?.outcome, {
    status: "refused",
    reason: "teardown_unconfirmed",
  });
  assert.equal([...leases.values()][0]?.quarantined, true);
});

test("a cancelled frame cannot publish evidence while cleanup is outstanding", async () => {
  const { result: admission, leases } = broker();
  const controller = new AbortController();
  let confirm!: () => void;
  const wait = new Promise<void>((done) => {
    confirm = done;
  });
  const result = qualifyPhysicalMatrix(
    admission,
    clock,
    target,
    "cancel",
    revision,
    {
      approved: () => true,
      async run(request, lease, signal) {
        controller.abort();
        assert.equal(signal.aborted, true);
        assert.equal(leases.get(request.jobId)?.lease, lease);
        await wait;
        return { value: observation(request), teardown: "confirmed_stopped" };
      },
    },
    controller.signal,
  );
  assert.equal(leases.size, 1);
  confirm();
  const done = await result;
  assert.equal(done.status, "cancelled");
  assert.deepEqual(done.cells[0]?.outcome, { status: "refused", reason: "cancelled" });
  assert.equal(leases.size, 0);
});

test("revoking a running approval sends cancellation and retains the lease until teardown", async () => {
  const { result: admission, leases } = broker();
  let tick = () => {};
  const polling: AdmissionClock = {
    now: clock.now,
    after: (delay: number, fn: () => void) => {
      if (delay === 250) tick = fn;
      return () => {};
    },
  };
  let valid = true;
  let finish!: () => void;
  let running: AbortSignal | undefined;
  const settled = new Promise<void>((done) => {
    finish = done;
  });
  const result = qualifyPhysicalMatrix(
    admission,
    polling,
    target,
    "poll",
    revision,
    {
      approved: () => valid,
      async run(request, _lease, signal) {
        running = signal;
        await settled;
        return { value: observation(request), teardown: "confirmed_stopped" };
      },
    },
    new AbortController().signal,
  );
  valid = false;
  tick();
  assert.equal(running?.aborted, true);
  assert.equal(leases.size, 1);
  finish();
  assert.deepEqual((await result).cells[0]?.outcome, {
    status: "refused",
    reason: "physical_approval_withdrawn",
  });
  assert.equal(leases.size, 0);
});
