import assert from "node:assert/strict";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  type Decision,
  type Draft,
  sealRecord,
  type Sha256,
  sha256,
} from "@generatedart/contracts";
import {
  FakeAdapter,
  type FakeStep,
  Gateway,
  GatewayError,
  type GatewayEvent,
  type GatewayRequest,
  VirtualClock,
} from "@generatedart/gateway";
import {
  Budget,
  type BudgetLimits,
  BudgetExhausted,
  type BudgetResource,
  countReviews,
  type DeviceRate,
  type Dimensions,
  percentiles,
  type Period,
  report,
  runWithinBudget,
  type Sample,
  sampleFromEvent,
  TelemetryLog,
  validateSample,
} from "../src/index.ts";

const allowed: Dimensions = {
  workloads: ["repo-qa", "repair"],
  devices: ["synthetic-host"],
  models: ["synthetic-coder@r1"],
  reasons: ["deadline", "cancelled_by_caller", "stream_ended_early", "no_permitted_model"],
};
const sample = (overrides: Partial<Sample> = {}): Sample => ({
  version: 1,
  day: "2026-01-02",
  route: "code",
  operation: "generate",
  workload: "repair",
  device: "synthetic-host",
  model: "synthetic-coder@r1",
  classification: "internal",
  phase: "steady",
  evidenceClass: "synthetic",
  outcome: "ok",
  reason: null,
  refused: false,
  attempts: 1,
  queueUs: 10,
  firstTokenUs: 100,
  decodeUs: 900,
  renderUs: null,
  busyUs: 1000,
  totalUs: 1010,
  inputTokens: 5,
  outputTokens: 7,
  peakMemoryBytes: null,
  energyMillijoules: null,
  ...overrides,
});
const rate: DeviceRate = {
  device: "synthetic-host",
  microsPerHour: 3_600_000,
  currency: "EUR",
  sourceDate: "2026-01-01",
  source: "synthetic rate for tests",
};
const target = {
  route: "code",
  device: "synthetic-host",
  workload: "repair",
  evidenceClass: "synthetic",
  day: "2026-01-02",
} as const;
const period: Period = { from: "2026-01-01", missingSamples: 0 };
const AT = "2026-01-03T00:00:00.000Z";
const review = (
  n: number,
  verdict: Decision["verdict"],
  minute = 0,
  kind: Decision["kind"] = "review",
  overrides: Partial<Draft<Decision>> = {},
) =>
  sealRecord<"Decision">({
    schema: "Decision",
    schemaVersion: 1,
    id: `dec_review-${n}-${minute}`,
    project: "synthetic",
    classification: "internal",
    policyVersion: "policy-0",
    createdAt: `2026-01-02T00:${String(minute).padStart(2, "0")}:00.000Z`,
    provenance: {
      producer: "verifier-1",
      method: "human",
      evidenceClass: "synthetic",
      derivedFrom: [],
    },
    subject: null,
    kind,
    verdict,
    target: { digest: sha256(`patch ${n}`), authoredBy: "writer-1" },
    decidedBy: { id: "verifier-1", role: "verifier" },
    reasons: ["synthetic"],
    evidence: [{ id: "rcp_synthetic", digest: sha256("receipt") }],
    expiresAt: null,
    ...overrides,
  } satisfies Draft<Decision>);
const locate = (digest: Sha256) =>
  [0, 1, 2].some((n) => sha256(`patch ${n}`) === digest) ? { ...target, job: digest } : undefined;

describe("sample allowlist", () => {
  it("rejects content, identifiers and secrets in any field", () => {
    for (const leak of [
      { prompt: "SENTINEL" },
      { embedding: [0.1] },
      { documentId: "SENTINEL" },
      { screenshot: "SENTINEL" },
      { workload: "0x52908400098527886E0F7030069857D2E4169EE7" },
      { device: "SENTINEL-laptop" },
      { model: "SENTINEL" },
      { reason: "SENTINEL" },
      { outcome: "SENTINEL" },
      { day: "2026-01-02T10:11:12.000Z" },
    ]) {
      assert.throws(
        () => validateSample({ ...sample(), ...leak }, allowed),
        (error: Error) => error.name === "TelemetryError" && !error.message.includes("SENTINEL"),
        JSON.stringify(leak),
      );
    }
  });

  it("rejects missing, negative and fractional measurements", () => {
    const { energyMillijoules: _, ...missing } = sample();
    assert.throws(() => validateSample(missing, allowed), /energyMillijoules/);
    assert.throws(() => validateSample(sample({ busyUs: -1 }), allowed), /busyUs/);
    assert.throws(() => validateSample(sample({ inputTokens: 0.5 }), allowed), /inputTokens/);
  });
});

describe("jobs replayed through the gateway", () => {
  const done: FakeStep = { type: "done", finish: "stop" };
  const wait = (ms: number): FakeStep => ({ type: "wait", ms });
  const usage: FakeStep = { type: "usage", inputTokens: 4, outputTokens: 6 };
  const say: FakeStep = { type: "text", text: "SENTINEL" };
  const request = (overrides: Partial<GatewayRequest> = {}): GatewayRequest => ({
    project: "synthetic",
    principal: { id: "reader-1", role: "reader" },
    classification: "internal",
    purpose: "engineering",
    route: "code",
    input: { operation: "generate", messages: [{ role: "user", content: "SENTINEL" }] },
    contextLimit: 100,
    deadlineMs: 1000,
    budget: { maxOutputTokens: 50, maxAttempts: 2 },
    ...overrides,
  });
  const setup = (scripts: FakeStep[][], allow = true) => {
    const clock = new VirtualClock();
    const events: GatewayEvent[] = [];
    const adapter = new FakeAdapter({ clock, script: (_, n) => scripts[n - 1]! });
    const gateway = new Gateway({
      clock,
      onEvent: (event) => events.push(event),
      policy: () => ({ allow, reason: "SENTINEL", policyVersion: "p" }),
      adapters: [adapter],
      routes: (["code", "embedding", "reranking"] as const).map((route) => ({
        route,
        models: ["synthetic-coder"],
        fallback: false,
      })),
      models: [
        {
          id: "synthetic-coder",
          adapterId: "fake",
          runtimeName: "synthetic",
          revision: "r1",
          weightsDigest: null,
          tokenizer: "words",
          quantization: "none",
          operations: ["generate", "embed", "rerank"],
          routes: ["code", "embedding", "reranking"],
          contextTokens: 100,
          maxOutputTokens: 50,
          imageTokens: null,
          maxClassification: "private",
          rights: {
            license: "LicenseRef-synthetic",
            status: "verified",
            permittedPurposes: ["engineering"],
            basis: null,
            expiresAt: null,
          },
          enabled: true,
        },
      ],
    });
    const samples = () =>
      events.map((event) =>
        sampleFromEvent(
          event,
          { day: "2026-01-02", workload: "repair", device: "synthetic-host", phase: "steady" },
          allowed,
        ),
      );
    return { adapter, clock, gateway, samples };
  };

  it("totals canceled, retried, concurrent and partly measured jobs exactly", async () => {
    const { clock, gateway, samples } = setup([
      [wait(100), say, wait(200), usage, done], // job 1, measured
      [wait(50)], // job 2, cut off. Its retry joins the back of the queue
      [wait(70), say, done], // job 3, which reports no usage
      [wait(5000)], // job 2 again, stopped by its deadline at 1000 ms
    ]);
    await clock.drive(
      Promise.allSettled([gateway.run(request()), gateway.run(request()), gateway.run(request())]),
    );
    const [group, ...rest] = report(samples(), period);
    assert.deepEqual(rest, []);
    assert.equal(group?.jobs, 3);
    assert.deepEqual(group.outcomes, { deadline_exceeded: 1, ok: 2 });
    assert.deepEqual(group.reasons, { deadline: 1 });
    assert.equal(group.retries, 1);
    // One slot, held without a gap: 300 + 50 + 70 + (1000 - 420).
    assert.deepEqual(group.busyUs, { firstRun: 0, steady: 1_000_000 });
    assert.deepEqual(group.outputTokens, { known: 6, samples: 1, unknown: 2 });
    assert.deepEqual(group.energyMillijoules, { known: 0, samples: 0, unknown: 3 });
    assert.deepEqual(group.latencyUs.firstToken, { p50: 70_000, p95: 100_000, samples: 2 });
    assert.ok(!JSON.stringify([samples(), group]).includes("SENTINEL"));
  });

  it("counts policy denials and hides unlisted reasons", async () => {
    const { gateway, samples } = setup([], false);
    await assert.rejects(gateway.run(request()));
    const [group] = report(samples(), period);
    assert.deepEqual(group?.outcomes, { policy_denied: 1 });
    assert.deepEqual(group.reasons, { no_permitted_model: 1 });
    assert.equal(group.busyUs.steady, 0);
  });

  it("refuses automatically when the budget runs out", async () => {
    const { clock, gateway, samples } = setup([
      [usage, done],
      [usage, done],
      [usage, done],
    ]);
    const stops: BudgetResource[] = [];
    const limits = { requests: null, tokens: 215, busyMs: null, costMicros: null };
    const budget = new Budget(limits, (resource) => stops.push(resource));
    const run = () => runWithinBudget(gateway, budget, request());
    // Each request reserves 200 tokens and settles at the 10 it used.
    await clock.drive(run());
    assert.equal(budget.held.tokens, 10);
    await clock.drive(run());
    await assert.rejects(run(), BudgetExhausted);
    await assert.rejects(run(), /stopped/);
    assert.deepEqual(stops, ["tokens"]);
    assert.equal(samples().length, 2);
  });

  it("reserves the context limit for every embedded or ranked item", async () => {
    const items = ["a", "b", "c"];
    for (const [route, input] of [
      ["embedding", { operation: "embed", inputs: items }],
      ["reranking", { operation: "rerank", query: "q", documents: items }],
    ] as const) {
      const { clock, gateway, adapter } = setup([]);
      const limits = { requests: null, tokens: 599, busyMs: null, costMicros: null };
      const call = () => request({ route, input });
      // Three items of up to 100 tokens, twice.
      await assert.rejects(runWithinBudget(gateway, new Budget(limits), call()), BudgetExhausted);
      const budget = new Budget({ ...limits, tokens: 600 });
      const usage = { inputTokens: 250, outputTokens: null };
      adapter.embed = async () => ({ vectors: [[1], [1], [1]], usage });
      adapter.rerank = async () => ({ scores: [1, 1, 1], usage });
      await clock.drive(runWithinBudget(gateway, budget, call()));
      assert.equal(budget.held.tokens, 250, "input use is complete without an output count");
    }
  });

  it("keeps the reservation when a chat reports only part of its use", async () => {
    const partial: FakeStep = { type: "usage", inputTokens: 4, outputTokens: null };
    const { clock, gateway } = setup([[partial, done]]);
    const budget = new Budget({ requests: null, tokens: 1000, busyMs: null, costMicros: null });
    await clock.drive(runWithinBudget(gateway, budget, request()));
    assert.equal(budget.held.tokens, 100);
  });

  it("does not let a runtime claim fewer tokens than it was sent or wrote", async () => {
    const limits = { requests: null, tokens: 1000, busyMs: null, costMicros: null };
    const charge = async (inputTokens: number, outputTokens: number) => {
      const { clock, gateway } = setup([[say, { type: "usage", inputTokens, outputTokens }, done]]);
      const budget = new Budget(limits);
      await clock.drive(runWithinBudget(gateway, budget, request()));
      return budget.held.tokens;
    };
    assert.equal(await charge(0, 0), 100, "not measured, so charged as reserved");
    // The gateway's own count of this prompt is 2.
    assert.equal(await charge(1, 3), 5);
    assert.equal(await charge(9, 3), 12);
  });

  it("charges the full reservation when an earlier attempt failed", async () => {
    const usage: FakeStep = { type: "usage", inputTokens: 4, outputTokens: 1 };
    const { clock, gateway } = setup([[{ type: "fail", kind: "transient" }], [usage, done]]);
    const budget = new Budget({ requests: null, tokens: 1000, busyMs: null, costMicros: null });
    const result = await clock.drive(runWithinBudget(gateway, budget, request()));
    assert.equal(result.attempts.length, 2);
    assert.equal(budget.held.tokens, 200);
  });

  it("charges what a failed request reported when that is more than reserved", async () => {
    const over: FakeStep = { type: "usage", inputTokens: 4, outputTokens: 9000 };
    const { clock, gateway } = setup([[say, over, done]]);
    const budget = new Budget({ requests: null, tokens: 1000, busyMs: null, costMicros: null });
    await assert.rejects(clock.drive(runWithinBudget(gateway, budget, request())), /output_limit/);
    assert.equal(budget.held.tokens, 9004);
    assert.equal(budget.signal.aborted, true);
  });

  it("charges nothing for a model that was passed over", async () => {
    const error = new GatewayError("adapter_failure", "transient");
    error.attempts = (
      ["model_unavailable", "context_overflow", "policy_denied", "adapter_failure"] as const
    ).map((outcome) => ({ modelId: "m", outcome, reportedTokens: null }));
    const gateway = { run: () => Promise.reject(error) } as unknown as Gateway;
    const budget = new Budget({ requests: null, tokens: 1000, busyMs: null, costMicros: null });
    await assert.rejects(runWithinBudget(gateway, budget, request()));
    assert.equal(budget.held.tokens, 200);
  });

  it("adds the reported use of every attempt", async () => {
    const late: FakeStep = { type: "usage", inputTokens: 4, outputTokens: 146 };
    const fine: FakeStep = { type: "usage", inputTokens: 4, outputTokens: 1 };
    const { clock, gateway } = setup([
      [late, { type: "fail", kind: "transient" }],
      [fine, done],
    ]);
    const budget = new Budget({ requests: null, tokens: 1000, busyMs: null, costMicros: null });
    await clock.drive(runWithinBudget(gateway, budget, request()));
    assert.equal(budget.held.tokens, 250);
  });

  it("keeps a finished result when the rate fails, and charges it as reserved", async () => {
    const broken = () => {
      throw new Error("no rate");
    };
    for (const later of [() => NaN, () => -1, () => Infinity, () => null, broken]) {
      const { clock, gateway } = setup([[usage, done]]);
      const budget = new Budget({ requests: null, tokens: null, busyMs: null, costMicros: 10 });
      let asked = 0;
      const result = await clock.drive(
        runWithinBudget(gateway, budget, request(), () => (asked++ === 0 ? 7 : later())),
      );
      assert.equal(result.output.kind, "text");
      assert.equal(budget.held.costMicros, 7);
    }
  });

  it("reserves the whole deadline before it starts", async () => {
    const { gateway } = setup([]);
    const busyMs = request().deadlineMs - 1;
    const budget = new Budget({ requests: null, tokens: null, busyMs, costMicros: null });
    await assert.rejects(runWithinBudget(gateway, budget, request()), /busyMs/);
  });

  it("charges a partial report that is larger than the reservation", async () => {
    const partial: FakeStep = { type: "usage", inputTokens: 140, outputTokens: null };
    const { clock, gateway } = setup([[partial, done]]);
    const budget = new Budget({ requests: null, tokens: 1000, busyMs: null, costMicros: null });
    await clock.drive(runWithinBudget(gateway, budget, request()));
    assert.equal(budget.held.tokens, 140);
  });

  it("charges the time and cost that were measured", async () => {
    const { clock, gateway } = setup([[wait(250), usage, done]]);
    const budget = new Budget({ requests: null, tokens: null, busyMs: 9999, costMicros: 9999 });
    await clock.drive(runWithinBudget(gateway, budget, request(), (ms) => ms * 2));
    assert.deepEqual([budget.held.busyMs, budget.held.costMicros], [250, 500]);
  });

  it("keeps a finished result when the alert for a stopped budget fails", async () => {
    const limits = { requests: null, tokens: null, busyMs: null, costMicros: 10 };
    // A rejection nobody handles would end the test process.
    for (const alert of [
      () => {
        throw new Error("pager is down");
      },
      () => Promise.reject(new Error("pager is down")),
    ]) {
      const { clock, gateway } = setup([[usage, done]]);
      const budget = new Budget(limits, alert);
      // Costs more than was reserved, so settling it stops the budget.
      let asked = 0;
      const result = await clock.drive(
        runWithinBudget(gateway, budget, request(), () => (asked++ === 0 ? 1 : 99)),
      );
      assert.equal(result.output.kind, "text");
      assert.equal(budget.signal.aborted, true);
    }
  });

  it("charges failed work in full and stops running work", async () => {
    const { clock, gateway } = setup([[{ type: "crash" }], [{ type: "hang" }]]);
    const budget = new Budget({ requests: null, tokens: 1000, busyMs: null, costMicros: null });
    await assert.rejects(clock.drive(runWithinBudget(gateway, budget, request())));
    assert.equal(budget.held.tokens, 200);
    const running = runWithinBudget(gateway, budget, request());
    budget.stop("busyMs");
    await assert.rejects(clock.drive(running), /cancelled/);
  });
});

describe("budget", () => {
  const limits = { requests: null, tokens: null, busyMs: 100, costMicros: null };
  const amount = (busyMs: number) => ({ requests: 1, tokens: 0, busyMs, costMicros: null });

  it("prevents concurrent jobs from overshooting together", () => {
    const budget = new Budget(limits);
    budget.reserve(amount(60));
    assert.throws(() => budget.reserve(amount(60)), BudgetExhausted);
  });

  it("charges unknown use as reserved, settles once and stops on overrun", () => {
    const budget = new Budget(limits);
    const reservation = budget.reserve(amount(60));
    reservation.settle({});
    reservation.settle({ busyMs: 0 });
    assert.equal(budget.held.busyMs, 60);
    budget.reserve(amount(10)).settle({ busyMs: 50 });
    assert.equal(budget.signal.aborted, true);
  });

  it("does not call an unknown cost zero", () => {
    const budget = new Budget(limits);
    assert.equal(budget.held.costMicros, 0);
    const [first, second] = [budget.reserve(amount(1)), budget.reserve(amount(1))];
    assert.equal(budget.held.costMicros, null);
    first.settle({ costMicros: 5 });
    first.settle({ costMicros: 5 });
    assert.equal(budget.held.costMicros, null);
    second.settle({ costMicros: 6 });
    assert.equal(budget.held.costMicros, 11);
    budget.reserve(amount(1)).settle({});
    assert.equal(budget.held.costMicros, null);
  });

  it("does not let an unusable amount disable the cap", () => {
    const budget = new Budget(limits);
    const reservation = budget.reserve(amount(60));
    for (const busyMs of [NaN, -1, Infinity]) {
      assert.throws(() => {
        reservation.settle({ busyMs });
      }, RangeError);
    }
    assert.equal(budget.held.busyMs, 60);
    assert.throws(() => budget.reserve(amount(60)), BudgetExhausted);
  });

  it("holds time and cost, and cannot be lifted through the caller's object", () => {
    const open: { -readonly [K in keyof BudgetLimits]: BudgetLimits[K] } = {
      requests: 1,
      tokens: null,
      busyMs: null,
      costMicros: 10,
    };
    const budget = new Budget(open);
    const cost = { requests: 1, tokens: 0, busyMs: 5, costMicros: 6 };
    budget.reserve(cost);
    assert.deepEqual(budget.held, cost);
    open.requests = null;
    open.costMicros = null;
    assert.throws(() => budget.reserve(cost), BudgetExhausted);
    const spend = new Budget({ ...limits, busyMs: null, costMicros: 10 });
    spend.reserve(cost);
    assert.throws(() => spend.reserve(cost), /costMicros/);
  });

  it("refuses unknown cost under a spend cap and unusable numbers", () => {
    const budget = new Budget({ ...limits, costMicros: 5 });
    assert.throws(() => budget.reserve(amount(1)), /unknown_cost/);
    assert.throws(() => new Budget({ ...limits, busyMs: NaN }), RangeError);
    assert.throws(() => new Budget(limits).reserve(amount(-5)), RangeError);
  });
});

describe("cost per accepted result", () => {
  it("is null with zero accepted results and without a rate", () => {
    const samples = [sample()];
    assert.equal(report(samples, period)[0]?.cost, null);
    const rejected = countReviews([review(0, "reject")], locate, AT);
    const [group] = report(samples, period, rejected, [rate]);
    assert.deepEqual(group?.review, { accepted: 0, rejected: 1 });
    assert.equal(group.cost?.microsPerAccepted, null);
    assert.equal(group.cost.micros, 1);
  });

  it("spreads all work, including failures, over accepted results", () => {
    // One micro-unit per millisecond: 3000 + 2000 + 1000 ms.
    const samples = [
      sample({ busyUs: 3_000_000, phase: "first_run" }),
      sample({ busyUs: 2_000_000, outcome: "cancelled", reason: "cancelled_by_caller" }),
      sample({ busyUs: 1_000_000 }),
    ];
    const reviews = countReviews(
      [review(0, "approve"), review(1, "approve"), review(2, "reject")],
      locate,
      AT,
    );
    const [group] = report(samples, period, reviews, [rate]);
    assert.deepEqual(group?.busyUs, { firstRun: 3_000_000, steady: 3_000_000 });
    assert.deepEqual(group.cost, {
      currency: "EUR",
      sourceDate: "2026-01-01",
      micros: 6000,
      microsPerAccepted: 3000,
    });
  });

  it("rounds cost up and refuses more reviewed results than jobs", () => {
    const both = countReviews([review(0, "reject"), review(1, "reject")], locate, AT);
    assert.throws(() => report([sample()], period, both, [rate]), /than jobs recorded/);
    const approved = countReviews([review(0, "approve"), review(1, "approve")], locate, AT);
    const samples = [sample({ busyUs: 1001 }), sample({ busyUs: 2000 })];
    const [group] = report(samples, period, approved, [rate]);
    // 3.001 micro-units over two results.
    assert.deepEqual([group?.cost?.micros, group?.cost?.microsPerAccepted], [4, 2]);
  });

  it("reports the highest memory use seen", () => {
    const [group] = report(
      [null, 5, 9, 7].map((peakMemoryBytes) => sample({ peakMemoryBytes })),
      period,
    );
    assert.equal(group?.peakMemoryBytes, 9);
  });

  it("uses the latest decision and withdraws revoked approvals", () => {
    const accepted = (...decisions: Decision[]) =>
      countReviews(decisions, locate, AT).filter((r) => r.accepted).length;
    assert.equal(accepted(review(0, "approve"), review(0, "approve", 1)), 1);
    assert.equal(accepted(review(0, "reject", 2), review(0, "approve", 1)), 0);
    assert.equal(accepted(review(0, "approve"), review(0, "revoke", 1, "revocation")), 0);
    assert.throws(() => accepted(review(0, "approve"), review(0, "reject")), /same time/);
    const forged = { ...review(0, "approve"), decidedBy: { id: "writer-1", role: "verifier" } };
    assert.throws(() => accepted(forged as Decision), /self-approval/);
  });

  it("does not let synthetic reviews count toward observed work", () => {
    const observed = [sample({ evidenceClass: "observed" })];
    const located = { ...target, job: "job-1", evidenceClass: "observed" } as const;
    const reviews = countReviews([review(0, "approve")], () => located, AT);
    assert.deepEqual(reviews, []);
    const [group] = report(observed, period, reviews, [rate]);
    assert.equal(group?.cost?.microsPerAccepted, null);
  });

  it("does not let a synthetic decision replace an observed one", () => {
    const located = { ...target, job: "job-1", evidenceClass: "observed" } as const;
    const provenance = {
      producer: "verifier-1",
      method: "human",
      evidenceClass: "observed",
      derivedFrom: [],
    } satisfies Decision["provenance"];
    const real = review(0, "approve", 0, "review", { provenance });
    for (const other of [review(0, "reject", 5), review(0, "revoke", 5, "revocation")]) {
      const observed = countReviews([real, other], () => located, AT).filter(
        (r) => r.target.evidenceClass === "observed",
      );
      assert.deepEqual(
        observed.map((r) => r.accepted),
        [true],
      );
      assert.equal(countReviews([other, real], () => located, AT).length, 1);
    }
    // On a synthetic job both kinds count, and the later one decides.
    for (const [verdict, kind, left] of [
      ["reject", "review", [false]],
      ["revoke", "revocation", []],
    ] as const) {
      const correction = review(0, verdict, 5, kind, { provenance });
      const counted = countReviews([review(0, "approve"), correction], locate, AT);
      assert.deepEqual(
        counted.map((r) => r.accepted),
        left,
      );
    }
  });

  it("judges a tie only when it decides, in any order", () => {
    const tied = [review(0, "approve"), review(0, "reject")];
    const later = review(0, "approve", 1);
    const rest = tied.toReversed();
    for (const order of [
      [...tied, later],
      [later, ...rest],
      [tied[0]!, later, tied[1]!],
    ]) {
      assert.equal(countReviews(order, locate, AT)[0]?.accepted, true);
    }
    assert.throws(() => countReviews(rest, locate, AT), /same time/);
    // The same decision twice is no tie.
    assert.equal(countReviews([later, later], locate, AT).length, 1);
  });

  it("needs an exact instant, so an expired approval cannot come back", () => {
    for (const at of ["2026-01-03", "", "2026-01-03T00:00:00Z", "3"]) {
      assert.throws(() => countReviews([review(0, "approve")], locate, at), /UTC instant/);
    }
  });

  it("counts several outputs of one job as one result", () => {
    const located = { ...target, job: "job-1" };
    const count = (...decisions: Decision[]) => {
      const reviews = countReviews(decisions, () => located, AT);
      return report([sample(), sample()], period, reviews)[0]?.review;
    };
    const one = { accepted: 1, rejected: 0 };
    assert.deepEqual(count(review(0, "approve"), review(1, "approve")), one);
    assert.deepEqual(count(review(0, "reject"), review(1, "approve")), one);
    assert.deepEqual(count(review(0, "approve"), review(1, "reject")), one);
    for (const job of ["", undefined as never]) {
      assert.throws(
        () => countReviews([review(0, "approve")], () => ({ ...target, job }), AT),
        /needs its job/,
      );
    }
  });

  it("ignores abstentions and expired or future decisions", () => {
    const accepted = (at: string, ...decisions: Decision[]) =>
      countReviews(decisions, locate, at).filter((r) => r.accepted).length;
    assert.equal(accepted(AT, review(0, "approve"), review(0, "abstain", 1)), 1);
    const expiresAt = "2026-01-02T12:00:00.000Z";
    const brief = review(0, "approve", 0, "review", { expiresAt });
    assert.equal(accepted("2026-01-02T11:00:00.000Z", brief), 1);
    assert.equal(accepted(expiresAt, brief), 0);
    assert.equal(accepted("2026-01-01T00:00:00.000Z", brief), 0);
  });

  it("refuses a unit cost when some of the work is missing", () => {
    const both = countReviews([review(0, "approve"), review(1, "approve")], locate, AT);
    assert.throws(() => report([sample()], period, both, [rate]), /more results were reviewed/);
    const failed = sample({ outcome: "cancelled", reason: "cancelled_by_caller" });
    assert.throws(
      () => report([sample(), failed], period, both, [rate]),
      /more results were reviewed/,
    );
    const [group] = report([sample(), sample()], { ...period, missingSamples: 1 }, both, [rate]);
    assert.equal(group?.period.missingSamples, 1);
    assert.equal(group.cost?.microsPerAccepted, null);
  });

  it("does not let results from before the period share its cost", () => {
    const both = [review(0, "approve"), review(1, "approve")];
    const day = (digest: Sha256) => (digest === sha256("patch 0") ? "2026-01-01" : "2026-01-02");
    const reviews = countReviews(
      both,
      (digest) => ({ ...target, job: digest, day: day(digest) }),
      AT,
    );
    const recent = { from: "2026-01-02", missingSamples: 0 };
    // Two jobs were recorded, but only one of the accepted results came from this period.
    const [group] = report([sample(), sample()], recent, reviews, [rate]);
    assert.deepEqual([group?.review.accepted, group?.cost?.microsPerAccepted], [1, 2]);
    const early = [sample({ day: "2026-01-01" })];
    assert.throws(() => report(early, recent), /older than the period/);
    for (const missingSamples of [NaN, -1, 0.5]) {
      assert.throws(() => report([sample()], { ...recent, missingSamples }), /missing samples/);
    }
  });

  it("does not let synthetic work count toward observed work", () => {
    const observed = review(0, "approve", 0, "review", {
      provenance: { ...review(0, "approve").provenance, evidenceClass: "observed" },
    });
    const [counted] = countReviews([observed], locate, AT);
    assert.equal(counted?.target.evidenceClass, "synthetic");
  });

  it("reports a large log", () => {
    const many = Array.from({ length: 150_000 }, () => sample({ peakMemoryBytes: 5 }));
    assert.equal(report(many, period)[0]?.peakMemoryBytes, 5);
  });

  it("requires a dated source for a rate", () => {
    assert.throws(
      () => report([], period, [], [{ ...rate, sourceDate: "2026-02-30" }]),
      /dated source/,
    );
    assert.throws(
      () => report([], period, [], [{ ...rate, sourceDate: "recently" }]),
      /dated source/,
    );
    assert.throws(() => report([], period, [], [{ ...rate, source: " " }]), /dated source/);
    assert.throws(() => report([], period, [], [rate, rate]), /two rates/);
  });

  it("computes nearest-rank percentiles", () => {
    const values = Array.from({ length: 20 }, (_, i) => i + 1);
    assert.deepEqual(percentiles(values), { p50: 10, p95: 19, samples: 20 });
    assert.equal(percentiles([]), null);
  });
});

describe("local log", () => {
  let dir: string;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "ga-telemetry-"));
  });
  after(() => {
    rmSync(dir, { recursive: true });
  });

  it("keeps a bounded window and leaves other files alone", () => {
    let today = "2026-01-01";
    const log = new TelemetryLog(join(dir, "a"), allowed, { days: 2, maxBytes: 1e6 }, () => today);
    writeFileSync(join(dir, "a", "notes.txt"), "");
    for (today of ["2026-01-01", "2026-01-02", "2026-01-03"]) log.append(sample({ day: today }));
    assert.equal(log.read().period.from, "2026-01-02");
    assert.deepEqual(
      log.read().samples.map((s) => s.day),
      ["2026-01-02", "2026-01-03"],
    );
    assert.ok(readdirSync(join(dir, "a")).includes("notes.txt"));
  });

  it("refuses a sample from a later day, which retention would not remove", () => {
    const path = join(dir, "later");
    const log = new TelemetryLog(path, allowed, { days: 1, maxBytes: 1e6 }, () => "2026-01-02");
    assert.throws(() => log.append(sample({ day: "2026-01-03" })), /later day/);
    assert.deepEqual(readdirSync(path), []);
  });

  it("counts an event it cannot store, instead of losing it silently", () => {
    const path = join(dir, "events");
    const log = new TelemetryLog(path, allowed, { days: 1, maxBytes: 1e6 }, () => "2026-01-02");
    const event: GatewayEvent = {
      outcome: "ok",
      reason: null,
      route: "code",
      operation: "generate",
      classification: "internal",
      modelId: "synthetic-coder",
      modelRevision: "r1",
      adapterId: "fake",
      evidenceClass: "synthetic",
      refused: false,
      usage: { inputTokens: 1, outputTokens: 1 },
      timing: null,
      totalMs: 1,
      busyMs: 1,
      attempts: 1,
    };
    const context = {
      day: "2026-01-02",
      workload: "repair",
      device: "synthetic-host",
      phase: "steady",
    } as const;
    assert.equal(log.record(event, context), true);
    assert.equal(log.record({ ...event, modelId: "undeclared" }, context), false);
    assert.equal(log.record(event, { ...context, day: "2026-01-03" }), false);
    const { samples, period: kept } = log.read();
    assert.deepEqual([samples.length, kept.missingSamples], [1, 2]);
    // A directory in the way of the day's file, and then of the count too.
    rmSync(join(path, "2026-01-02.jsonl"));
    mkdirSync(join(path, "2026-01-02.jsonl"));
    assert.equal(log.record(event, context), false);
    rmSync(join(path, "2026-01-02.jsonl"), { recursive: true });
    assert.equal(log.read().period.missingSamples, 3);
    rmSync(path, { recursive: true });
    assert.equal(log.record(event, context), false);
    mkdirSync(path, { mode: 0o700 });
    assert.equal(log.read().period.missingSamples, 1);
  });

  it("says that a sample past the window was not stored", () => {
    const path = join(dir, "old");
    const log = new TelemetryLog(path, allowed, { days: 1, maxBytes: 1e6 }, () => "2026-01-02");
    assert.equal(log.append(sample({ day: "2026-01-01" })), false);
    assert.deepEqual(readdirSync(path), []);
  });

  it("counts a line that was cut short as missing and keeps the rest", () => {
    const path = join(dir, "torn");
    const log = new TelemetryLog(path, allowed, { days: 1, maxBytes: 1e6 }, () => "2026-01-02");
    log.append(sample());
    appendFileSync(join(path, "2026-01-02.jsonl"), '{"attempts":1,"bu');
    assert.equal(log.read().period.missingSamples, 1);
    log.append(sample());
    const { samples, period: kept } = log.read();
    assert.deepEqual([samples.length, kept.missingSamples], [2, 1]);
  });

  it("keeps the rest readable when a name is no longer declared", () => {
    const path = join(dir, "renamed");
    const today = () => "2026-01-02";
    const retention = { days: 1, maxBytes: 1e6 };
    const log = new TelemetryLog(path, allowed, retention, today);
    log.append(sample());
    const workload = "retired";
    const before = { ...allowed, workloads: [...allowed.workloads, workload] };
    new TelemetryLog(path, before, retention, today).append(sample({ workload }));
    assert.equal(log.read().samples.length, 1);
    assert.equal(log.read().period.missingSamples, 1);
  });

  it("stays private and outside Git", () => {
    const open = (path: string) => new TelemetryLog(path, allowed, { days: 1, maxBytes: 1 });
    mkdirSync(join(dir, "repo", ".git"), { recursive: true });
    assert.throws(() => open(join(dir, "repo", "telemetry")), /outside every Git/);
    mkdirSync(join(dir, "shared"));
    chmodSync(join(dir, "shared"), 0o755);
    assert.throws(() => open(join(dir, "shared")), /open to other users/);
  });

  it("counts what the size cap drops and refuses unlisted values", () => {
    const open = () =>
      new TelemetryLog(join(dir, "b"), allowed, { days: 1, maxBytes: 700 }, () => "2026-01-02");
    const log = open();
    assert.equal(log.append(sample()), true);
    assert.equal(log.append(sample()), false);
    assert.equal(open().append(sample()), false);
    assert.equal(open().read().period.missingSamples, 2, "the count survives a restart");
    for (const maxBytes of [NaN, Infinity, -1]) {
      assert.throws(() => new TelemetryLog(join(dir, "c"), allowed, { days: 1, maxBytes }));
    }
    assert.throws(() => log.append(sample({ workload: "SENTINEL" })), /workload/);
    assert.equal(log.read().samples.length, 1);
  });
});
