import { type Decision, type Sha256, validateRecord } from "@generatedart/contracts";
import { isDay, type Sample, TelemetryError } from "./sample.ts";

/** A sum that keeps track of what it does not include. */
export interface Total {
  readonly known: number;
  readonly samples: number;
  readonly unknown: number;
}

export interface Percentiles {
  readonly p50: number;
  readonly p95: number;
  readonly samples: number;
}

/** What a set of samples covers. */
export interface Period {
  /** First day covered. Work from earlier days, and its reviews, are left out. */
  readonly from: string;
  /** Samples of these days known to be lost. */
  readonly missingSamples: number;
}

/** What one hour of a device costs, from a dated source. */
export interface DeviceRate {
  readonly device: string;
  /** Millionths of one currency unit. */
  readonly microsPerHour: number;
  readonly currency: string;
  readonly sourceDate: string;
  readonly source: string;
}

export interface GroupKey {
  readonly route: Sample["route"];
  readonly device: string;
  readonly workload: string;
  readonly evidenceClass: Sample["evidenceClass"];
}

export interface Cost {
  readonly currency: string;
  readonly sourceDate: string;
  /** Rounded up to a whole micro-unit. */
  readonly micros: number;
  /**
   * Null when nothing was accepted, because zero accepted results have no unit cost. Also
   * null when samples were dropped, because the missing work would make it look cheaper.
   */
  readonly microsPerAccepted: number | null;
}

export interface GroupReport extends GroupKey {
  readonly jobs: number;
  readonly outcomes: Readonly<Record<string, number>>;
  /** Reasons behind every outcome other than `ok`. */
  readonly reasons: Readonly<Record<string, number>>;
  readonly refusals: number;
  readonly retries: number;
  readonly busyUs: { readonly firstRun: number; readonly steady: number };
  readonly inputTokens: Total;
  readonly outputTokens: Total;
  readonly energyMillijoules: Total;
  /** Metered energy per independently accepted job, including the energy of failed jobs. */
  readonly energyMillijoulesPerAccepted: number | null;
  readonly renderUs: Total;
  readonly peakMemoryBytes: number | null;
  /** Successful steady-state jobs only, so warm-up and fast failures do not skew them. */
  readonly latencyUs: {
    readonly queue: Percentiles | null;
    readonly firstToken: Percentiles | null;
    readonly total: Percentiles | null;
  };
  /** Covers the whole report. With missing samples, every total here is a minimum. */
  readonly period: Period;
  readonly review: { readonly accepted: number; readonly rejected: number };
  /** Null when the device has no rate. */
  readonly cost: Cost | null;
}

/** The recorded job that produced the reviewed output. */
export interface ReviewTarget extends GroupKey {
  /** Any stable name for the job. Several outputs of one job are one result. */
  readonly job: string;
  /** The day in the job's sample. */
  readonly day: string;
}

/**
 * Counts independent review outcomes as of one instant. The latest verdict on each target
 * stands until it expires. A revocation withdraws it and an abstention changes nothing. A job
 * counts once however many outputs it had, and is accepted if any of them was.
 * Contract validation has already ruled out self-approval.
 */
export function countReviews(
  decisions: readonly Decision[],
  locate: (target: Sha256) => ReviewTarget | undefined,
  at: string,
): { target: ReviewTarget; accepted: boolean }[] {
  const latest = new Map<string, { decision: Decision; target: ReviewTarget }>();
  for (const decision of decisions) {
    validateRecord(decision);
    if (decision.kind !== "review" && decision.kind !== "revocation") continue;
    if (decision.verdict === "abstain" || decision.createdAt > at) continue;
    const located = locate(decision.target.digest);
    if (located === undefined) continue;
    const target =
      decision.provenance.evidenceClass === "synthetic"
        ? { ...located, evidenceClass: "synthetic" as const }
        : located;
    const key = JSON.stringify([decision.target.digest, target.evidenceClass]);
    const previous = latest.get(key)?.decision;
    if (previous?.createdAt === decision.createdAt && previous.digest !== decision.digest) {
      throw new TelemetryError("decisions", "two decisions on one target have the same time");
    }
    if (previous === undefined || previous.createdAt < decision.createdAt) {
      latest.set(key, { decision, target });
    }
  }
  const counted = [...latest.values()].flatMap(({ decision, target }) => {
    if (decision.verdict !== "approve" && decision.verdict !== "reject") return [];
    if (decision.expiresAt !== null && decision.expiresAt <= at) return [];
    return [{ target, accepted: decision.verdict === "approve" }];
  });
  const jobs = new Map<string, (typeof counted)[number]>();
  for (const item of counted) {
    if (!item.target.job) throw new TelemetryError("reviews", "a review needs its job");
    const key = JSON.stringify([item.target.job, item.target.evidenceClass]);
    if (jobs.get(key)?.accepted !== true) jobs.set(key, item);
  }
  return [...jobs.values()];
}

const total = (samples: readonly Sample[], pick: (s: Sample) => number | null): Total => {
  const values = samples.map(pick).filter((value) => value !== null);
  return {
    known: exactNumber(
      values.reduce((a, b) => a + b, 0),
      "measurementTotal",
    ),
    samples: values.length,
    unknown: samples.length - values.length,
  };
};

/** Nearest-rank percentiles. Null without data. */
export function percentiles(values: readonly number[]): Percentiles | null {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p: number) => sorted[Math.ceil(p * sorted.length) - 1];
  const p50 = at(0.5);
  const p95 = at(0.95);
  return p50 === undefined || p95 === undefined ? null : { p50, p95, samples: sorted.length };
}

function tally(values: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of values.toSorted()) counts[value] = (counts[value] ?? 0) + 1;
  return counts;
}

function checkRates(rates: readonly DeviceRate[]): Map<string, DeviceRate> {
  for (const rate of rates) {
    if (!Number.isSafeInteger(rate.microsPerHour) || rate.microsPerHour < 0) {
      throw new TelemetryError("microsPerHour", "rate must be a whole number of micro-units");
    }
    if (!isDay(rate.sourceDate) || rate.source.trim() === "") {
      throw new TelemetryError("sourceDate", "a rate needs a dated source");
    }
  }
  const map = new Map(rates.map((rate) => [rate.device, rate]));
  if (map.size !== rates.length) throw new TelemetryError("device", "a device has two rates");
  return map;
}

const succeeded = (job: Sample) => job.outcome === "ok";

const exactNumber = (value: number, field: string) => {
  if (!Number.isSafeInteger(value))
    throw new TelemetryError(field, "aggregate exceeds safe integer range");
  return value;
};
const divideUp = (a: bigint, b: bigint) => exactNumber(Number((a + b - 1n) / b), "cost");

/**
 * Aggregates by route, device, workload and evidence class. Synthetic data stays separate.
 * A result counts only if its job is inside the period. Otherwise old results would share
 * the cost of recent work and make it look cheaper.
 */
export function report(
  samples: readonly Sample[],
  period: Period,
  allReviews: ReturnType<typeof countReviews> = [],
  rates: readonly DeviceRate[] = [],
): GroupReport[] {
  const { from, missingSamples } = period;
  if (!isDay(from) || !Number.isSafeInteger(missingSamples) || missingSamples < 0) {
    throw new TelemetryError("period", "needs a first day and a whole count of missing samples");
  }
  if (samples.some((sample) => sample.day < from)) {
    throw new TelemetryError("period", "a sample is older than the period");
  }
  if (allReviews.some((r) => !isDay(r.target.day))) {
    throw new TelemetryError("reviews", "a review needs the day of its job");
  }
  const reviews = allReviews.filter((r) => r.target.day >= from);
  const rateFor = checkRates(rates);
  const keyOf = (key: GroupKey) =>
    JSON.stringify([key.route, key.device, key.workload, key.evidenceClass]);
  const groups = new Map<string, { key: GroupKey; samples: Sample[] }>();
  for (const sample of samples) {
    const { route, device, workload, evidenceClass } = sample;
    const key = { route, device, workload, evidenceClass };
    const group = groups.get(keyOf(key)) ?? { key, samples: [] };
    group.samples.push(sample);
    groups.set(keyOf(key), group);
  }
  const reviewKey = (r: (typeof reviews)[number]) => keyOf(r.target);
  if (reviews.some((r) => !groups.has(reviewKey(r)))) {
    // Dropping it would quietly change a unit cost.
    throw new TelemetryError("reviews", "a review matches no recorded jobs");
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([id, { key, samples: jobs }]) => {
      const reviewed = reviews.filter((r) => reviewKey(r) === id);
      const accepted = reviewed.filter((r) => r.accepted).length;
      if (reviewed.length > jobs.length || accepted > jobs.filter(succeeded).length) {
        // Some of the work behind these results is not in the samples, so cost would be low.
        throw new TelemetryError("reviews", "more results were reviewed than jobs recorded");
      }
      const failed = jobs.filter((job) => job.outcome !== "ok");
      const typical = jobs.filter((job) => job.outcome === "ok" && job.phase === "steady");
      const latency = (pick: (s: Sample) => number | null) =>
        percentiles(typical.map(pick).filter((value) => value !== null));
      const busy = (phase: Sample["phase"]) =>
        jobs.filter((job) => job.phase === phase).reduce((n, job) => n + job.busyUs, 0);
      const firstRun = exactNumber(busy("first_run"), "firstRunUs");
      const steady = exactNumber(busy("steady"), "steadyUs");
      const memory = jobs.map((job) => job.peakMemoryBytes).filter((value) => value !== null);
      const rate = rateFor.get(key.device);
      const energy = total(jobs, (job) => job.energyMillijoules);
      const spend = (BigInt(firstRun) + BigInt(steady)) * BigInt(rate?.microsPerHour ?? 0);
      const hour = 3_600_000_000n;
      return {
        ...key,
        jobs: jobs.length,
        outcomes: tally(jobs.map((job) => job.outcome)),
        reasons: tally(failed.map((job) => job.reason ?? "unspecified")),
        refusals: jobs.filter((job) => job.refused).length,
        retries: jobs.reduce((n, job) => n + Math.max(0, job.attempts - 1), 0),
        busyUs: { firstRun, steady },
        inputTokens: total(jobs, (job) => job.inputTokens),
        outputTokens: total(jobs, (job) => job.outputTokens),
        energyMillijoules: energy,
        energyMillijoulesPerAccepted:
          key.evidenceClass === "observed" &&
          accepted > 0 &&
          missingSamples === 0 &&
          energy.unknown === 0
            ? energy.known / accepted
            : null,
        renderUs: total(jobs, (job) => job.renderUs),
        peakMemoryBytes: memory.length === 0 ? null : memory.reduce((a, b) => Math.max(a, b)),
        latencyUs: {
          queue: latency((job) => job.queueUs),
          firstToken: latency((job) => job.firstTokenUs),
          total: latency((job) => job.totalUs),
        },
        period,
        review: { accepted, rejected: reviewed.length - accepted },
        cost:
          rate === undefined
            ? null
            : {
                currency: rate.currency,
                sourceDate: rate.sourceDate,
                micros: divideUp(spend, hour),
                microsPerAccepted:
                  accepted === 0 || missingSamples > 0
                    ? null
                    : divideUp(spend, hour * BigInt(accepted)),
              },
      };
    });
}
