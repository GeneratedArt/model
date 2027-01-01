export { estimateKvCache, type KvCacheGeometry } from "./kv-cache.ts";

export interface AdmissionClock {
  now(): number;
  after(ms: number, fn: () => void): () => void;
}

export type MemoryKind = "system" | "unified" | "discrete";

export interface Capacity {
  readonly kind: MemoryKind;
  readonly epoch: number;
  readonly sampledAtMs: number;
  /** Bytes available to managed workloads, before subtracting leases in this store. */
  readonly allocatableBytes: number;
}

export interface Demand {
  /** Canonical physical memory pool. CPU and accelerators sharing RAM must use the same ID. */
  readonly deviceId: string;
  readonly jobId: string;
  readonly epoch: number;
  readonly kind: MemoryKind;
  readonly modelDigest: string | null;
  /** Only a trusted supervisor may supply a verified reuse identity. */
  readonly residentIdentity: string | null;
  readonly residentBytes: number;
  /** Transient memory excluding the separately supplied KV estimate, if present. */
  readonly peakAdditionalBytes: number;
  readonly kvCacheBytes?: number;
  /** An explicit render allocation consumes reserved render headroom in this pool. */
  readonly workload?: "inference" | "render";
  /** Minimum extra headroom for a simultaneous render in this pool. */
  readonly renderReserveBytes: number;
  readonly deadlineMs: number;
}

export interface Lease {
  readonly deviceId: string;
  readonly jobId: string;
  readonly epoch: number;
}

export interface HeldLease {
  readonly lease: Lease;
  readonly demand: Demand;
  readonly quarantined: boolean;
}

export type LeaseStore = Pick<Map<string, HeldLease>, "get" | "set" | "delete" | "values">;
export type RefusalReason =
  | "invalid_demand"
  | "capacity_unknown"
  | "capacity_stale"
  | "profile_mismatch"
  | "stale_epoch"
  | "request_too_large"
  | "duplicate_job"
  | "queue_full"
  | "deadline"
  | "cancelled"
  | "budget_denied";

type FinalDecision =
  | { readonly status: "granted"; readonly lease: Lease }
  | { readonly status: "refused"; readonly reason: RefusalReason };

export type Admission =
  | FinalDecision
  | { readonly status: "queued"; readonly result: Promise<FinalDecision>; cancel(): void };

interface Options {
  readonly clock: AdmissionClock;
  readonly sample: (deviceId: string) => Capacity | null;
  readonly leases: LeaseStore;
  readonly maxSampleAgeMs: number;
  readonly maxQueuedPerDevice: number;
}

interface Waiter {
  readonly demand: Demand;
  readonly reserveBudget: () => boolean;
  finish(result: FinalDecision): void;
}

const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/u;
const id = (value: string) => typeof value === "string" && ID.test(value);
const SHA256 = /^[a-f0-9]{64}$/u;
const bytes = (value: number) => Number.isSafeInteger(value) && value >= 0;
const time = (value: number) => Number.isFinite(value) && value >= 0;
const memoryKind = (kind: unknown) =>
  kind === "system" || kind === "unified" || kind === "discrete";
const refused = (reason: RefusalReason): FinalDecision => ({ status: "refused", reason });

function valid(demand: Demand): boolean {
  const workload = demand.workload as unknown;
  return (
    id(demand.deviceId) &&
    id(demand.jobId) &&
    bytes(demand.epoch) &&
    memoryKind(demand.kind) &&
    bytes(demand.residentBytes) &&
    bytes(demand.peakAdditionalBytes) &&
    (demand.kvCacheBytes === undefined || bytes(demand.kvCacheBytes)) &&
    (workload === undefined ||
      workload === "inference" ||
      (workload === "render" &&
        demand.modelDigest === null &&
        demand.residentBytes === 0 &&
        (demand.kvCacheBytes ?? 0) === 0 &&
        demand.renderReserveBytes === 0)) &&
    bytes(demand.renderReserveBytes) &&
    time(demand.deadlineMs) &&
    (demand.modelDigest === null ||
      (typeof demand.modelDigest === "string" && SHA256.test(demand.modelDigest))) &&
    (demand.residentIdentity === null ||
      (demand.modelDigest !== null && id(demand.residentIdentity)))
  );
}

/** BigInt keeps a large sum from rounding below a safe-integer capacity. */
function requiredBytes(demands: readonly Demand[]): bigint {
  let total = 0n;
  let render = 0;
  let activeRender = 0n;
  const residents = new Set<string>();
  for (const demand of demands) {
    total += BigInt(demand.peakAdditionalBytes);
    total += BigInt(demand.kvCacheBytes ?? 0);
    if (demand.workload === "render") activeRender += BigInt(demand.peakAdditionalBytes);
    render = Math.max(render, demand.renderReserveBytes);
    if (demand.residentIdentity !== null) {
      const key = JSON.stringify([
        demand.epoch,
        demand.residentIdentity,
        demand.modelDigest,
        demand.residentBytes,
      ]);
      if (residents.has(key)) continue;
      residents.add(key);
    }
    total += BigInt(demand.residentBytes);
  }
  const remainingRender = BigInt(render) - activeRender;
  return total + (remainingRender > 0n ? remainingRender : 0n);
}

/** One scheduler per host and lease store. Mutations are synchronous within its event loop. */
export class DeviceAdmission {
  readonly #options: Options;
  readonly #queues = new Map<string, Waiter[]>();
  readonly #queued = new Set<string>();
  readonly #epochs = new Map<string, number>();
  readonly #draining = new Set<string>();

  constructor(options: Options) {
    if (!time(options.maxSampleAgeMs) || !bytes(options.maxQueuedPerDevice)) {
      throw new RangeError("invalid admission limits");
    }
    this.#options = { ...options };
  }

  /** The optional budget callback reserves #15 budget once, at grant time, before dispatch. */
  reserve(
    request: Demand,
    signal?: AbortSignal,
    reserveBudget: () => boolean = () => true,
  ): Admission {
    if (!valid(request) || request.deadlineMs - this.#options.clock.now() > 2_147_483_647) {
      return refused("invalid_demand");
    }
    if (signal?.aborted === true) return refused("cancelled");
    if (this.#queued.has(request.jobId) || this.#options.leases.get(request.jobId) !== undefined) {
      return refused("duplicate_job");
    }

    const demand = Object.freeze({ ...request });
    const check = this.#check(demand);
    if (typeof check === "string") return refused(check);
    const queue = this.#queues.get(demand.deviceId) ?? [];
    if (queue.length === 0 && !this.#draining.has(demand.deviceId) && this.#fits(demand, check)) {
      const decision = this.#grant(demand, reserveBudget);
      if (decision.status === "refused") this.refresh(demand.deviceId);
      return decision;
    }
    if (queue.length >= this.#options.maxQueuedPerDevice) return refused("queue_full");

    let resolve!: (decision: FinalDecision) => void;
    const result = new Promise<FinalDecision>((done) => {
      resolve = done;
    });
    let stopTimer: () => void = () => undefined;
    const waiter: Waiter = {
      demand,
      reserveBudget,
      finish: (decision) => {
        stopTimer();
        signal?.removeEventListener("abort", cancel);
        this.#queued.delete(demand.jobId);
        resolve(decision);
      },
    };
    const remove = (reason: RefusalReason) => {
      const index = queue.indexOf(waiter);
      if (index < 0) return;
      queue.splice(index, 1);
      waiter.finish(refused(reason));
      this.refresh(demand.deviceId);
    };
    const cancel = () => {
      remove("cancelled");
    };
    queue.push(waiter);
    this.#queues.set(demand.deviceId, queue);
    this.#queued.add(demand.jobId);
    signal?.addEventListener("abort", cancel, { once: true });
    stopTimer = this.#options.clock.after(
      Math.max(0, demand.deadlineMs - this.#options.clock.now()),
      () => {
        remove("deadline");
      },
    );
    return { status: "queued", result, cancel };
  }

  /** Unconfirmed teardown holds the full allocation and prevents resident reuse. */
  release(lease: Lease, outcome: "confirmed_stopped" | "unconfirmed"): boolean {
    const current = this.#options.leases.get(lease.jobId);
    if (current?.lease !== lease) return false;
    if (outcome !== "confirmed_stopped") {
      this.#options.leases.set(lease.jobId, { ...current, quarantined: true });
      return true;
    }
    this.#options.leases.delete(lease.jobId);
    this.refresh(lease.deviceId);
    return true;
  }

  /** Recheck a pool after the sampler publishes a new capacity or device epoch. */
  refresh(deviceId: string): void {
    const queue = this.#queues.get(deviceId);
    if (queue === undefined || this.#draining.has(deviceId)) return;
    this.#draining.add(deviceId);
    try {
      for (;;) {
        const waiter = queue[0];
        if (waiter === undefined) break;
        const check = this.#check(waiter.demand);
        if (typeof check !== "string" && !this.#fits(waiter.demand, check)) break;
        queue.shift();
        waiter.finish(
          typeof check === "string"
            ? refused(check)
            : this.#grant(waiter.demand, waiter.reserveBudget),
        );
      }
    } finally {
      this.#draining.delete(deviceId);
      if (queue.length === 0) this.#queues.delete(deviceId);
    }
  }

  #check(demand: Demand): Capacity | RefusalReason {
    if (demand.deadlineMs <= this.#options.clock.now()) return "deadline";
    const sample = this.#options.sample(demand.deviceId);
    const now = this.#options.clock.now();
    if (demand.deadlineMs <= now) return "deadline";
    if (
      !sample ||
      !bytes(sample.allocatableBytes) ||
      !bytes(sample.epoch) ||
      !memoryKind(sample.kind)
    ) {
      return "capacity_unknown";
    }
    if (
      !time(sample.sampledAtMs) ||
      sample.sampledAtMs > now ||
      now - sample.sampledAtMs > this.#options.maxSampleAgeMs
    )
      return "capacity_stale";
    const latest = Math.max(this.#epochs.get(demand.deviceId) ?? 0, sample.epoch);
    this.#epochs.set(demand.deviceId, latest);
    if (sample.epoch !== latest || demand.epoch !== latest) return "stale_epoch";
    if (demand.kind !== sample.kind) return "profile_mismatch";
    if (requiredBytes([demand]) > BigInt(sample.allocatableBytes)) return "request_too_large";
    return sample;
  }

  #fits(demand: Demand, capacity: Capacity): boolean {
    const demands = [demand];
    for (const held of this.#options.leases.values()) {
      if (held.lease.deviceId !== demand.deviceId) continue;
      // An old generation or uncertain worker cannot safely share the new worker's memory.
      if (
        held.quarantined ||
        held.demand.epoch !== demand.epoch ||
        held.demand.kind !== capacity.kind
      )
        return false;
      demands.push(held.demand);
    }
    return requiredBytes(demands) <= BigInt(capacity.allocatableBytes);
  }

  #grant(demand: Demand, reserveBudget: () => boolean): FinalDecision {
    const { deviceId, jobId, epoch } = demand;
    const lease = Object.freeze({ deviceId, jobId, epoch });
    const leases = this.#options.leases;
    leases.set(jobId, { lease, demand, quarantined: false });
    try {
      if (reserveBudget()) return { status: "granted", lease };
    } catch {
      // Only a stable, content-free reason crosses the scheduling boundary.
    }
    leases.delete(jobId);
    return refused("budget_denied");
  }
}

/** One execution and the supervisor's independent decision about its process lifetime. */
export interface SupervisedExecution<T> {
  readonly value: T;
  readonly teardown: "confirmed_stopped" | "unconfirmed";
}

/** The lease survives cancellation until the host proves the worker has stopped. */
export async function runAdmitted<T>(
  broker: DeviceAdmission,
  demand: Demand,
  signal: AbortSignal,
  launch: (lease: Lease) => Promise<SupervisedExecution<T>>,
) {
  const admission = broker.reserve(demand, signal);
  const decision = admission.status === "queued" ? await admission.result : admission;
  if (decision.status === "refused") return decision;
  const { lease } = decision;
  const cancelled = () => signal.aborted;
  if (cancelled()) {
    broker.release(lease, "confirmed_stopped");
    return { status: "refused", reason: "cancelled" } as const;
  }
  let teardown: SupervisedExecution<T>["teardown"] = "unconfirmed";
  try {
    const execution = await launch(lease);
    teardown = execution.teardown;
    if (cancelled()) return { status: "refused", reason: "cancelled" } as const;
    return { status: "completed", value: execution.value, teardown } as const;
  } finally {
    broker.release(lease, teardown);
  }
}
