import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DeviceAdmission,
  estimateKvCache,
  runAdmitted,
  type SupervisedExecution,
  type Admission,
  type AdmissionClock,
  type Capacity,
  type Demand,
  type HeldLease,
} from "../src/index.ts";

const GiB = 1024 ** 3;

class Clock implements AdmissionClock {
  #now = 0;
  readonly #timers = new Set<{ at: number; fn: () => void }>();
  now() {
    return this.#now;
  }
  after(ms: number, fn: () => void) {
    const timer = { at: this.#now + ms, fn };
    this.#timers.add(timer);
    return () => {
      this.#timers.delete(timer);
    };
  }
  advance(to: number) {
    this.#now = to;
    const due = [...this.#timers].filter((timer) => timer.at <= to);
    for (const timer of due.sort((a, b) => a.at - b.at)) {
      if (this.#timers.delete(timer)) timer.fn();
    }
  }
}

function setup(maxQueuedPerDevice = 2) {
  const clock = new Clock();
  const base: Capacity = { kind: "unified", epoch: 1, sampledAtMs: 0, allocatableBytes: 8 * GiB };
  const capacity = new Map([
    ["pool", base],
    ["other", base],
  ]);
  const leases = new Map<string, HeldLease>();
  const admission = new DeviceAdmission({
    clock,
    sample: (id) => capacity.get(id) ?? null,
    leases,
    maxSampleAgeMs: 100,
    maxQueuedPerDevice,
  });
  return { admission, clock, base, capacity, leases };
}

function demand(jobId: string, overrides: Partial<Demand> = {}): Demand {
  return {
    jobId,
    deviceId: "pool",
    kind: "unified",
    epoch: 1,
    modelDigest: "a".repeat(64),
    residentIdentity: null,
    residentBytes: 4 * GiB,
    peakAdditionalBytes: 2 * GiB,
    renderReserveBytes: 0,
    deadlineMs: 1000,
    ...overrides,
  };
}

function grant(decision: Admission) {
  assert.equal(decision.status, "granted");
  return decision.lease;
}

function queued(decision: Admission) {
  assert.equal(decision.status, "queued");
  return decision;
}

test("shares one 8 GiB pool across adapters and admits a second physical pool", async () => {
  const { admission, leases } = setup();
  const first = grant(admission.reserve(demand("adapter-a")));
  const second = queued(admission.reserve(demand("adapter-b")));
  const other = grant(admission.reserve(demand("adapter-b-gpu", { deviceId: "other" })));
  assert.equal(leases.size, 2);
  assert.equal(admission.release(first, "confirmed_stopped"), true);
  assert.equal(admission.release(first, "confirmed_stopped"), false);
  assert.deepEqual(grant(await second.result), { jobId: "adapter-b", deviceId: "pool", epoch: 1 });
  assert.equal(admission.release(other, "confirmed_stopped"), true);
});

test("reserves physical headroom across inference and render jobs", async () => {
  const { admission } = setup();
  const job = grant(admission.reserve(demand("model", { renderReserveBytes: 2 * GiB })));
  const render = queued(
    admission.reserve(
      demand("render", {
        modelDigest: null,
        residentBytes: 0,
        peakAdditionalBytes: GiB,
      }),
    ),
  );
  admission.release(job, "confirmed_stopped");
  grant(await render.result);
});

test("accounts for KV blocks and consumes render headroom only once", () => {
  const geometry = {
    layers: 32,
    kvHeads: 8,
    headSize: 128,
    contextTokens: 4095,
    sequences: 2,
    blockTokens: 16,
    keyBits: 16,
    valueBits: 8,
    overheadBytes: 16,
  };
  assert.equal(estimateKvCache(geometry), 768 * 1024 ** 2 + 16);
  assert.equal(estimateKvCache({ ...geometry, contextTokens: 4097 }), 771 * 1024 ** 2 + 16);
  assert.equal(estimateKvCache({ ...geometry, kvHeads: 0 }), null);
  assert.equal(estimateKvCache({ ...geometry, layers: Number.MAX_SAFE_INTEGER }), null);
  const { admission, leases } = setup();
  grant(
    admission.reserve(
      demand("model", {
        peakAdditionalBytes: GiB,
        kvCacheBytes: GiB,
        renderReserveBytes: 2 * GiB,
      }),
    ),
  );
  const render = demand("actual-render", {
    workload: "render",
    modelDigest: null,
    peakAdditionalBytes: 2 * GiB,
    residentBytes: 0,
  });
  const frame = grant(admission.reserve(render));
  assert.equal(admission.reserve({ ...render, jobId: "another-render" }).status, "queued");
  assert.equal(
    admission.reserve({ ...render, jobId: "fake-render", kvCacheBytes: 1 }).status,
    "refused",
  );
  admission.release(frame, "unconfirmed");
  assert.equal(leases.get("actual-render")?.quarantined, true);
  assert.equal(
    admission.reserve(demand("second", { residentBytes: 0, peakAdditionalBytes: 1 })).status,
    "queued",
  );
  assert.equal(leases.size, 2);
});

test("shares resident bytes only for a supervisor-verified matching allocation", async () => {
  const { admission } = setup();
  const first = grant(admission.reserve(demand("first", { residentIdentity: "worker-1" })));
  const second = grant(admission.reserve(demand("second", { residentIdentity: "worker-1" })));
  const mismatched = queued(
    admission.reserve(
      demand("different", {
        residentIdentity: "worker-1",
        modelDigest: "b".repeat(64),
      }),
    ),
  );
  admission.release(first, "confirmed_stopped");
  assert.equal(admission.reserve(demand("unverified")).status, "queued");
  admission.release(second, "confirmed_stopped");
  grant(await mismatched.result);
});

test("refuses unknown, stale, oversized and invalid memory inputs", () => {
  const { admission, clock, capacity, base } = setup();
  assert.deepEqual(admission.reserve(demand("missing", { deviceId: "unknown" })), {
    status: "refused",
    reason: "capacity_unknown",
  });
  assert.deepEqual(admission.reserve(demand("negative", { residentBytes: -1 })), {
    status: "refused",
    reason: "invalid_demand",
  });
  assert.deepEqual(
    admission.reserve(demand("overflow", { residentBytes: Number.MAX_SAFE_INTEGER })),
    { status: "refused", reason: "request_too_large" },
  );
  assert.deepEqual(admission.reserve(demand("wrong-memory", { kind: "discrete" })), {
    status: "refused",
    reason: "profile_mismatch",
  });
  clock.advance(101);
  assert.deepEqual(admission.reserve(demand("stale")), {
    status: "refused",
    reason: "capacity_stale",
  });
  capacity.set("pool", { ...base, sampledAtMs: 102 });
  assert.deepEqual(admission.reserve(demand("future")), {
    status: "refused",
    reason: "capacity_stale",
  });
});

test("quarantine survives a timeout and reset until trusted teardown is confirmed", async () => {
  const { admission, capacity, base, leases, clock } = setup();
  const lease = grant(admission.reserve(demand("first")));
  assert.equal(admission.release(lease, "unconfirmed"), true);
  assert.equal(leases.get("first")?.quarantined, true);
  const old = queued(admission.reserve(demand("old")));
  capacity.set("pool", { ...base, epoch: 2 });
  admission.refresh("pool");
  assert.deepEqual(await old.result, { status: "refused", reason: "stale_epoch" });
  const next = queued(admission.reserve(demand("next", { epoch: 2, deadlineMs: 10 })));
  clock.advance(10);
  assert.deepEqual(await next.result, { status: "refused", reason: "deadline" });
  assert.equal(leases.size, 1);
  assert.equal(admission.release({ ...lease }, "confirmed_stopped"), false);
  admission.release(lease, "confirmed_stopped");
  grant(admission.reserve(demand("new", { epoch: 2 })));
  capacity.set("pool", base);
  assert.deepEqual(admission.reserve(demand("rollback")), {
    status: "refused",
    reason: "stale_epoch",
  });
});

test("keeps FIFO order and charges only successful grant attempts once", async () => {
  const { admission, leases } = setup();
  const first = grant(admission.reserve(demand("first")));
  let budgetCalls = 0;
  const controller = new AbortController();
  const aborting = queued(
    admission.reserve(demand("abort"), controller.signal, () => {
      budgetCalls++;
      return true;
    }),
  );
  const next = queued(
    admission.reserve(demand("next"), undefined, () => {
      budgetCalls++;
      return false;
    }),
  );
  assert.deepEqual(admission.reserve(demand("next")), {
    status: "refused",
    reason: "duplicate_job",
  });
  assert.deepEqual(admission.reserve(demand("full")), { status: "refused", reason: "queue_full" });
  controller.abort();
  assert.deepEqual(await aborting.result, { status: "refused", reason: "cancelled" });
  const small = queued(
    admission.reserve(demand("small", { residentBytes: 0, peakAdditionalBytes: 1 })),
  );
  admission.release(first, "confirmed_stopped");
  assert.deepEqual(await next.result, { status: "refused", reason: "budget_denied" });
  grant(await small.result);
  assert.equal(budgetCalls, 1);
  assert.equal(leases.size, 1);
});

test("keeps the limit over 1,000 seeded pairs of arrivals and teardown orders", async () => {
  let rng = 537_115;
  for (let iteration = 0; iteration < 1_000; iteration++) {
    rng = (Math.imul(rng, 1_664_525) + 1_013_904_223) >>> 0;
    const { admission, leases } = setup();
    const [first, second] = (rng & 0x8000) === 0 ? ["a", "b"] : ["b", "a"];
    const active = grant(admission.reserve(demand(first)));
    const waiting = queued(admission.reserve(demand(second)));
    assert.equal(leases.size, 1);
    if ((rng & 0x10000) === 0) {
      waiting.cancel();
      assert.equal((await waiting.result).status, "refused");
      admission.release(active, "confirmed_stopped");
    } else {
      admission.release(active, "unconfirmed");
      assert.equal(leases.size, 1);
      admission.release(active, "confirmed_stopped");
      const next = grant(await waiting.result);
      assert.equal(leases.size, 1);
      admission.release(next, "confirmed_stopped");
    }
    assert.equal(leases.size, 0);
  }
});

test("preserves shared pool capacity through 1,000 mixed seeded interleavings", async () => {
  let state = 0xb48d2e31;
  const next = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
  for (let iteration = 0; iteration < 1000; iteration++) {
    const { admission, leases, capacity, base, clock } = setup(8);
    const pending: Extract<Admission, { status: "queued" }>["result"][] = [];
    const cancelled = new AbortController();
    const hold = grant(
      admission.reserve(
        demand("resident", {
          residentBytes: 3 * GiB,
          peakAdditionalBytes: 0,
          residentIdentity: "resident-epoch-1",
        }),
      ),
    );
    const submit = (job: Demand, signal?: AbortSignal) => {
      const decision = admission.reserve(job, signal);
      if (decision.status === "queued") pending.push(decision.result);
    };
    const operations = [
      () =>
        submit(
          demand("render", {
            workload: "render",
            modelDigest: null,
            residentBytes: 0,
            peakAdditionalBytes: (1 + (next() % 3)) * GiB,
          }),
        ),
      () =>
        submit(
          demand("cached", {
            residentBytes: 3 * GiB,
            residentIdentity: "resident-epoch-1",
            peakAdditionalBytes: GiB,
            kvCacheBytes: (1 + (next() % 2)) * GiB,
            renderReserveBytes: 2 * GiB,
          }),
          cancelled.signal,
        ),
      () => submit(demand("cold", { kvCacheBytes: GiB, renderReserveBytes: GiB })),
      () => submit(demand("independent", { deviceId: "other" })),
      () => {
        cancelled.abort();
      },
      () => {
        admission.release(hold, "unconfirmed");
      },
      () => {
        admission.release(hold, "confirmed_stopped");
      },
      () => {
        clock.advance(101);
        capacity.set("pool", { ...base, epoch: 2, sampledAtMs: 101 });
        admission.refresh("pool");
      },
      () => submit(demand("late", { epoch: 2, residentBytes: GiB, kvCacheBytes: GiB })),
    ];
    while (operations.length > 0) {
      operations.splice(next() % operations.length, 1)[0]?.();
      const held = [...leases.values()].filter(({ demand }) => demand.deviceId === "pool");
      const weights = new Map(
        held.map(({ demand }) => [demand.residentIdentity ?? demand.jobId, demand.residentBytes]),
      );
      const transient = held.reduce(
        (total, { demand }) => total + demand.peakAdditionalBytes + (demand.kvCacheBytes ?? 0),
        0,
      );
      const render =
        held.find(({ demand }) => demand.jobId === "render")?.demand.peakAdditionalBytes ?? 0;
      const reserve = Math.max(0, ...held.map(({ demand }) => demand.renderReserveBytes - render));
      assert.ok([...weights.values()].reduce((a, b) => a + b, 0) + transient + reserve <= 8 * GiB);
      assert.ok(new Set(held.map(({ demand }) => demand.epoch)).size <= 1);
    }
    clock.advance(1001);
    for (const { lease } of leases.values()) admission.release(lease, "confirmed_stopped");
    await Promise.all(pending);
    assert.equal(leases.size, 0);
  }
});

test("replays context and concurrency against independent adapter slots", async (t) => {
  const rows = [];
  for (const context of [4096, 16384, 32768]) {
    for (const clients of [1, 2, 4]) {
      const { admission, clock, base, capacity, leases } = setup(4);
      const waiting = [];
      const grants: { lease: ReturnType<typeof grant>; time: number }[] = [];
      const modelBytes = (3 + context / 8192) * GiB;
      const render = grant(
        admission.reserve(
          demand("render", {
            modelDigest: null,
            residentBytes: 0,
            peakAdditionalBytes: 2 * GiB,
          }),
        ),
      );
      for (let client = 0; client < clients; client++) {
        const result = admission.reserve(
          demand(`client-${client}`, {
            residentBytes: 3 * GiB,
            peakAdditionalBytes: modelBytes - 3 * GiB,
          }),
        );
        if (result.status === "granted") grants.push({ lease: result.lease, time: clock.now() });
        else {
          waiting.push(
            queued(result).result.then((decision) => {
              grants.push({ lease: grant(decision), time: clock.now() });
            }),
          );
        }
      }
      const occupied = () =>
        [...leases.values()].reduce(
          (sum, { demand: current }) => sum + current.residentBytes + current.peakAdditionalBytes,
          0,
        );
      let peakBytes = occupied();
      let completed = 0;
      const queueMs = [];
      for (let now = 10; completed < clients || now <= 10; now += 10) {
        const finishing = grants.splice(0);
        clock.advance(now);
        capacity.set("pool", { ...base, sampledAtMs: now });
        if (now === 10) admission.release(render, "confirmed_stopped");
        for (const { lease, time } of finishing) {
          queueMs.push(time);
          completed++;
          admission.release(lease, "confirmed_stopped");
        }
        await Promise.resolve();
        peakBytes = Math.max(peakBytes, occupied());
        assert.ok(now < 100);
      }
      await Promise.all(waiting);
      assert.equal(leases.size, 0);
      assert.ok(peakBytes <= base.allocatableBytes);
      rows.push({
        context,
        clients,
        shared: {
          peakBytes,
          queueP95Ms: Math.max(...queueMs),
          completed,
          refused: 0,
          starved: 0,
          jobsPerSecond: (1000 * completed) / clock.now(),
        },
        independent: {
          peakBytes: 2 * GiB + clients * modelBytes,
          queueP95Ms: 0,
          completed: clients,
          refused: 0,
          starved: 0,
          jobsPerSecond: (1000 * clients) / 10,
        },
      });
    }
  }
  assert.ok(rows.some(({ independent }) => independent.peakBytes > 8 * GiB));
  t.diagnostic(JSON.stringify({ evidenceClass: "synthetic", rows }));
});

test("time-stamps a fresh synchronous capacity sample after the admission check starts", () => {
  const clock = new Clock();
  const admission = new DeviceAdmission({
    clock,
    leases: new Map(),
    maxSampleAgeMs: 100,
    maxQueuedPerDevice: 1,
    sample: () => {
      clock.advance(clock.now() + 1);
      return { kind: "unified", epoch: 1, allocatableBytes: 8 * GiB, sampledAtMs: clock.now() };
    },
  });
  assert.equal(grant(admission.reserve(demand("new-sample"))).jobId, "new-sample");
  assert.deepEqual(admission.reserve(demand("deadline", { deadlineMs: 2 })), {
    status: "refused",
    reason: "deadline",
  });
});

test("keeps live reservations across cancellation and quarantines unconfirmed teardown", async () => {
  const { admission, leases } = setup();
  const abort = new AbortController();
  const supervised = Promise.withResolvers<SupervisedExecution<string>>();
  const execution = runAdmitted(
    admission,
    demand("worker"),
    abort.signal,
    () => supervised.promise,
  );
  const render = queued(
    admission.reserve(
      demand("render", {
        modelDigest: null,
        residentBytes: 0,
        peakAdditionalBytes: 3 * GiB,
      }),
    ),
  );
  abort.abort();
  const worker = leases.get("worker")?.lease;
  assert.ok(worker);
  assert.equal(leases.has("render"), false);
  supervised.resolve({ value: "response-discarded-by-caller", teardown: "unconfirmed" });
  assert.deepEqual(await execution, { status: "refused", reason: "cancelled" });
  assert.equal(leases.get("worker")?.quarantined, true);
  assert.equal(leases.has("render"), false);
  assert.equal(admission.release(worker, "confirmed_stopped"), true);
  grant(await render.result);
});
