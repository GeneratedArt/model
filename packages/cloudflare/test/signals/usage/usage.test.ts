import assert from "node:assert/strict";
import { test } from "node:test";
import { compileSchema } from "@generatedart/cloudflare";
import { fixtureRef } from "@generatedart/cloudflare/core/fixtures";
import { MANIFEST } from "@generatedart/cloudflare/core/operations";
import { total, windowOf } from "@generatedart/cloudflare/signals/contracts";
import {
  compareBudget,
  COST_REPORT_OUTCOME_SCHEMA,
  costPerOperation,
  findSpikes,
  inspectBilling,
  inspectUsage,
  QueryBudget,
  USAGE_REPORT_OUTCOME_SCHEMA,
  type CostReport,
} from "@generatedart/cloudflare/signals/usage";
import { context, IDS, ports, raise, run, sample } from "../contracts/provider.ts";

const DAY = 86_400_000;
const START = Date.parse("2026-01-05T00:00:00.000Z");
const window = windowOf(START, START + 3 * DAY);
const day = (n: number) => new Date(START + n * DAY).toISOString().replace(".000Z", "Z");
const row = (n: number, fields: object = {}) => ({
  ChargePeriodStart: day(n),
  ChargePeriodEnd: day(n + 1),
  x_BillableMetricId: "workers_requests",
  ConsumedUnit: "Requests",
  ConsumedQuantity: 100,
  BillingAccountName: "Private Name",
  SubAccountId: "private-subscription",
  ...fields,
});
const usagePorts = (rows: () => unknown, { owned = false, max = 10 } = {}) => {
  const base = ports({ "billing.usage.query": rows });
  // A zone is its own scope, and is also listed below its account.
  base.directory.add("atlas", fixtureRef({ kind: "zone", alias: "site" }), "zone_id", IDS.zone);
  return { ...base, budget: new QueryBudget(max, 60_000), ownsAccount: () => owned };
};
const query = { scopeAlias: "main", window, metricKeys: ["workers_requests"] };
const cost = { scopeAlias: "main", window };
const checkUsage = compileSchema(USAGE_REPORT_OUTCOME_SCHEMA, "malformed_response");
const checkCost = compileSchema(COST_REPORT_OUTCOME_SCHEMA, "malformed_response");

void test("zero usage, a missing day and a metric nobody reported are different", async () => {
  const rows = () => [row(0, { ConsumedQuantity: 0 }), row(1), row(2, { ConsumedQuantity: null })];
  const outcome = await inspectUsage(usagePorts(rows, { owned: true }), context(), {
    ...query,
    metricKeys: ["workers_requests", "queue_operations"],
  });
  checkUsage(JSON.parse(JSON.stringify(outcome)));
  assert.deepEqual(
    outcome.data?.lines.map((l) => l.quantity),
    [0, 100, null],
  );
  assert.deepEqual(outcome.data.notReported, ["queue_operations"]);
  assert.equal(outcome.status, "partial");
  const sparse = usagePorts(() => [row(0)], { owned: true });
  const holes = await inspectUsage(sparse, context(), query);
  assert.ok(holes.provenance.coverage.missing.includes("workers_requests: days without a row"));
  assert.ok(!JSON.stringify(outcome).toLowerCase().includes("private"));
});

void test("in a shared account only granted zones are shown", async () => {
  const p = usagePorts(() => [
    ...[0, 1, 2].map((n) => row(n, { x_ZoneId: IDS.zone })),
    row(0, { x_ZoneId: IDS.otherZone, ConsumedQuantity: 987_654 }),
    row(1, { x_ZoneId: null, ConsumedQuantity: 876_543 }),
  ]);
  const outcome = await inspectUsage(p, context(), query);
  assert.deepEqual(new Set(outcome.data?.lines.map((l) => l.attributedTo)), new Set(["site"]));
  assert.equal(outcome.data?.hasUnassigned, true);
  assert.equal(outcome.status, "partial");
  assert.ok(!/987654|876543/.test(JSON.stringify(outcome)));
  assert.deepEqual(p.client.calls[0]?.params?.["GroupBy"], [{ Type: "DIMENSION", Key: "zone_id" }]);
  const clean = usagePorts(() => [0, 1, 2].map((n) => row(n, { x_ZoneId: IDS.zone })));
  assert.equal((await inspectUsage(clean, context(), query)).status, "ok");
});

void test("the cost of a shared account is refused before a request", async () => {
  const p = usagePorts(() => [row(0, { BilledCost: 5, BillingCurrency: "USD" })]);
  const outcome = await inspectBilling(p, context(), cost);
  assert.deepEqual([outcome.status, p.client.calls.length], ["denied", 0]);
});

const priced = (n: number, amount: number | null, fields: object = {}) =>
  row(n, { BilledCost: amount, BillingCurrency: "USD", ...fields });

void test("totals reconcile with the lines, per currency, corrections included", async () => {
  const rows = () => [
    ...[priced(0, 0.1), priced(0, 0.2), priced(1, 0), priced(2, 1.5)],
    priced(2, -0.25, { ChargeClass: "Correction" }),
    priced(2, 7, { BillingCurrency: "EUR" }),
  ];
  const outcome = await inspectBilling(usagePorts(rows, { owned: true }), context(), cost);
  checkCost(JSON.parse(JSON.stringify(outcome)));
  const { data }: { data: CostReport | null } = outcome;
  assert.ok(data);
  assert.deepEqual(data.totals, [
    { currency: "EUR", amountNano: 7e9 },
    { currency: "USD", amountNano: 1.55e9 },
  ]);
  for (const { currency, amountNano } of data.totals) {
    const lines: CostReport["lines"] = data.lines.filter((l) => l.currency === currency);
    assert.equal(
      lines.reduce((sum, l) => sum + (l.amountNano ?? 0), 0),
      amountNano,
    );
  }
  // Exactly 0.3, although 0.1 + 0.2 is not in binary fractions.
  assert.deepEqual(
    data.signals.map((s) => s.value),
    [3e8, 0, 1.25e9],
  );
  assert.equal(data.signals[2]?.coverage.reason, "unpriced");
  assert.deepEqual([data.basis, data.isInvoice], ["rated_usage", false]);
});

void test("an unknown price is not free", async () => {
  const rows = () => [priced(0, 1), priced(0, null), priced(1, null), priced(2, 2)];
  const outcome = await inspectBilling(usagePorts(rows, { owned: true }), context(), cost);
  assert.equal(outcome.data?.unpriced, 2);
  assert.deepEqual(
    outcome.data.signals.map((s) => [s.value, s.coverage.reason]),
    [
      [1e9, "unpriced"],
      [null, "unpriced"],
      [2e9, null],
    ],
  );
  const empty = await inspectBilling(
    usagePorts(() => [], { owned: true }),
    context(),
    cost,
  );
  assert.deepEqual(empty.data?.totals, []);
  assert.ok(empty.data.signals.every((s) => s.value === null));
});

void test("days that may still grow are partial", async () => {
  const late = windowOf(START + 3 * DAY, START + 6 * DAY);
  const rows = () => [3, 4, 5].map((n) => priced(n, 1));
  const outcome = await inspectBilling(usagePorts(rows, { owned: true }), context(), {
    ...cost,
    window: late,
  });
  // Now is noon of January 10th, so the 8th and 9th have settled for a day only in part.
  assert.deepEqual(
    outcome.data?.signals.map((s) => s.coverage.reason),
    [null, "settling", "settling"],
  );
});

void test("a denied, alpha or odd answer gives no figure", async () => {
  for (const code of ["not_entitled", "forbidden", "provider_rejected"] as const) {
    const p = usagePorts(raise(code), { owned: true });
    const outcome = await inspectBilling(p, context(), cost);
    assert.deepEqual([outcome.error?.code, outcome.data], [code, null]);
  }
  for (const rows of [
    [row(3)],
    [row(-1)],
    [row(0, { ChargePeriodEnd: day(2) })],
    [row(0, { ConsumedQuantity: "100" })],
    [priced(0, 1, { BillingCurrency: "dollars" })],
    [priced(0, 1e300)],
    "nothing",
  ]) {
    const p = usagePorts(() => rows, { owned: true });
    const outcome = await inspectBilling(p, context(), cost);
    assert.equal(outcome.error?.code, "malformed_response", JSON.stringify(rows));
  }
});

void test("bad windows and a used-up budget send nothing", async () => {
  const p = usagePorts(() => [row(0)], { owned: true, max: 2 });
  for (const bad of [
    windowOf(START, START + 32 * DAY),
    windowOf(START + 1, START + DAY),
    windowOf(START + 6 * DAY, START + 8 * DAY),
  ]) {
    const outcome = await inspectUsage(p, context(), { ...query, window: bad });
    assert.equal(outcome.error?.code, "invalid_request");
  }
  assert.equal(p.client.calls.length, 0);
  await inspectUsage(p, context(), query);
  p.clock.advance(1000);
  await inspectBilling(p, context(), cost);
  const third = await inspectUsage(p, context(), query);
  assert.deepEqual([third.error?.code, third.error?.retryAfterMs], ["rate_limited", 59_000]);
  assert.equal(p.client.calls.length, 2);
  p.clock.advance(59_000);
  p.budget.take("atlas", p.clock.now());
});

const complete = { state: "complete", reason: null } as const;
const cut = { state: "partial", reason: "settling" } as const;

void test("an incomplete total can break a budget and never prove that it is kept", () => {
  const rule = { limitNanoUsd: 100, warnRatio: 0.8 };
  assert.equal(compareBudget({ value: 50, coverage: complete }, rule), "within");
  assert.equal(compareBudget({ value: 50, coverage: cut }, rule), "unknown");
  assert.equal(compareBudget({ value: 80, coverage: cut }, rule), "warning");
  assert.equal(compareBudget({ value: 100, coverage: complete }, rule), "warning");
  assert.equal(compareBudget({ value: 101, coverage: cut }, rule), "exceeded");
  const none = { value: null, coverage: { state: "none", reason: "no_rows" } } as const;
  assert.equal(compareBudget(none, rule), "unknown");
});

void test("cost per operation needs completed operations", () => {
  const spent = { value: 900, coverage: complete };
  assert.equal(costPerOperation(spent, { value: 3, coverage: complete }).nanoUsd, 300);
  const none = costPerOperation(spent, { value: 0, coverage: complete });
  assert.deepEqual([none.nanoUsd, none.caveats], [null, ["operations: none completed"]]);
  assert.deepEqual(costPerOperation(spent, { value: 3, coverage: cut }).caveats, [
    "operations: settling",
  ]);
});

void test("a spike needs a baseline of complete days", () => {
  const rule = { minDays: 3, ratio: 3, minIncrease: 10 };
  const spikes = (values: (number | null)[]) =>
    findSpikes(run(values), "queue.dead_lettered", rule).map((s) => [s.value, s.median]);
  assert.deepEqual(spikes([10, 12, 11, 90]), [[90, 11]]);
  assert.deepEqual(spikes([10, 11, 90]), []);
  assert.deepEqual(spikes([10, null, 11, 90]), []);
  assert.deepEqual(spikes([1, 1, 1, 9]), []);
  assert.deepEqual(spikes([0, 0, 0, 10]), [[10, 0]]);
  const two = [sample(), sample({ scopeAlias: "other" })];
  assert.throws(() => findSpikes(two, "queue.dead_lettered", rule), /one scope/);
});

void test("estimates and metered cost do not mix, and nothing here can spend", () => {
  const money = { unit: "nano_usd", scopeAlias: "main" } as const;
  const signals = [
    ...run([5], { ...money, kind: "cost.metered" }),
    ...run([null, 7], { ...money, kind: "cost.metered", origin: "local_estimate" }).slice(1),
  ];
  const span = windowOf(Date.parse("2026-01-10T11:00:00Z"), Date.parse("2026-01-10T11:02:00Z"));
  assert.throws(() => total(signals, "cost.metered", span), /origins/);
  const { descriptor } = MANIFEST.get("billing.usage.query");
  assert.deepEqual(
    [descriptor.risk, descriptor.path],
    ["READ", "/accounts/{account_id}/billable/usage"],
  );
  assert.ok(descriptor.permissionCandidates.includes("Billing Read"));
});

void test("rows of one day add up, and one unknown part makes the sum unknown", async () => {
  const quantity = async (...parts: (number | null)[]) => {
    const p = usagePorts(() => parts.map((n) => row(0, { ConsumedQuantity: n })), { owned: true });
    return (await inspectUsage(p, context(), query)).data?.lines.map((l) => l.quantity);
  };
  assert.deepEqual(await quantity(3, 4), [7]);
  assert.deepEqual(await quantity(3, null), [null]);
  assert.deepEqual(await quantity(null, 3), [null]);
});

void test("other metrics are left out and unfinished days are named", async () => {
  const late = windowOf(START + 3 * DAY, START + 5 * DAY);
  const rows = () => [row(3), row(4), row(3, { x_BillableMetricId: "something_else" })];
  const p = usagePorts(rows, { owned: true });
  const outcome = await inspectUsage(p, context(), { ...query, window: late });
  assert.deepEqual(
    outcome.data?.lines.map((l) => [l.metric, l.attributedTo]),
    [0, 1].map(() => ["workers_requests", "main"]),
  );
  assert.deepEqual(outcome.provenance.coverage.missing, ["workers_requests: settling"]);
  assert.equal(p.client.calls[0]?.params?.["GroupBy"], undefined);
  const failed = usagePorts(raise("forbidden"), { owned: true });
  assert.equal((await inspectUsage(failed, context(), query)).error?.code, "forbidden");
});

void test("too many lines are refused and not cut", async () => {
  const rows = () =>
    Array.from({ length: 1001 }, (_, i) => priced(i % 3, 1, { x_BillableMetricId: `metric_${i}` }));
  const outcome = await inspectBilling(usagePorts(rows, { owned: true }), context(), cost);
  assert.equal(outcome.error?.code, "response_too_large");
  // Only the metrics asked for count.
  const p = usagePorts(rows, { owned: true });
  const metricKeys = Array.from({ length: 20 }, (_, i) => `metric_${i}`);
  const few = await inspectUsage(p, context(), { ...query, metricKeys });
  assert.equal(few.data?.lines.length, 20);
});

void test("an unknown cost gives no cost per operation, and partial days no baseline", () => {
  const none = { value: null, coverage: { state: "none", reason: "unpriced" } } as const;
  const three = { value: 3, coverage: complete };
  assert.deepEqual(costPerOperation(none, three), {
    ...costPerOperation(three, three),
    ...{ nanoUsd: null, caveats: ["cost: unpriced"] },
  });
  const rule = { minDays: 3, ratio: 3, minIncrease: 10 };
  const partialDay = run([1], { coverage: cut });
  const days = [...partialDay, ...run([0, 10, 10, 90]).slice(1)];
  assert.deepEqual(findSpikes(days, "queue.dead_lettered", rule), []);
});

void test("only a shared account is asked for zones", async () => {
  const params = async (owned: boolean) => {
    const p = usagePorts(() => [], { owned });
    await inspectUsage(p, context(), query);
    return p.client.calls[0]?.params;
  };
  const { GroupBy, ...rest } = (await params(false)) as { GroupBy: unknown };
  assert.deepEqual(GroupBy, [{ Type: "DIMENSION", Key: "zone_id" }]);
  assert.deepEqual(await params(true), rest);
});

void test("a spike in one metric is not looked for in another", () => {
  const rule = { minDays: 3, ratio: 3, minIncrease: 10 };
  const list = [...run([10, 10, 10, 90]), ...run([1, 1, 1, 1], { kind: "queue.written" })];
  assert.deepEqual(findSpikes(list, "queue.written", rule), []);
  assert.equal(findSpikes(run([10, 10, 10, 30]), "queue.dead_lettered", rule).length, 1);
  assert.equal(findSpikes(run([10, 10, 10, 29]), "queue.dead_lettered", rule).length, 0);
});

// Found in review

void test("missing days of one zone are not hidden by another", async () => {
  const p = usagePorts(() => [
    ...[0, 1, 2].map((n) => row(n, { x_ZoneId: IDS.zone })),
    row(0, { x_ZoneId: IDS.otherZone }),
  ]);
  p.directory.add("atlas", fixtureRef({ kind: "zone", alias: "second" }), "zone_id", IDS.otherZone);
  const outcome = await inspectUsage(p, context(), query);
  assert.equal(outcome.data?.lines.length, 4);
  assert.deepEqual(outcome.provenance.coverage.missing, ["workers_requests: days without a row"]);
});

void test("a unit is a word, and anything else is not repeated", async () => {
  for (const unit of [IDS.zone, "Requests for person@example.test", "x".repeat(40)]) {
    const p = usagePorts(() => [row(0, { ConsumedUnit: unit })], { owned: true });
    const outcome = await inspectUsage(p, context(), query);
    assert.deepEqual(
      outcome.data?.lines.map((l) => [l.unit, l.quantity]),
      [["unrecognized", null]],
    );
    assert.ok(!JSON.stringify(outcome).includes(unit));
  }
  const kept = usagePorts(() => [row(0, { ConsumedUnit: "GB-seconds" })], { owned: true });
  assert.equal((await inspectUsage(kept, context(), query)).data?.lines[0]?.unit, "GB-seconds");
  const p = usagePorts(() => [priced(0, 1, { x_BillableMetricId: IDS.zone })], { owned: true });
  assert.equal((await inspectBilling(p, context(), cost)).error?.code, "malformed_response");
});

void test("the most lines with the longest names fit the size limit of a tool", async () => {
  const word = "u".repeat(20);
  const key = (n: number) => `m${String(n).padStart(99, "_")}`;
  const long = windowOf(START - 28 * DAY, START + 3 * DAY);
  const rows = (count: number, metrics: number) => () =>
    Array.from({ length: count }, (_, i) =>
      priced((i % 30) - 28, 1234.567891234, {
        ...{ x_BillableMetricId: key(Math.floor(i / 30) % metrics), x_ZoneId: IDS.zone },
        ...{ ConsumedUnit: Array(5).fill(word).join(" "), ConsumedQuantity: 123_456.789012345 },
      }),
    );
  const size = (outcome: object) => Buffer.byteLength(JSON.stringify(outcome));
  const metricKeys = Array.from({ length: 50 }, (_, i) => key(i));
  const ask = (count: number) => {
    const p = usagePorts(rows(count, 50));
    const zone = fixtureRef({ kind: "zone", alias: `z${"o".repeat(62)}`, scopeAlias: "main" });
    p.directory.add("atlas", zone, "zone_id", IDS.zone);
    return inspectUsage(p, context(), { ...query, window: long, metricKeys });
  };
  const usage = await ask(600);
  assert.equal(usage.data?.lines.length, 600, usage.error?.reason);
  // The fixture may show the zone under its short name, so the difference is added.
  const missing = 63 - (usage.data.lines[0]?.attributedTo.length ?? 0);
  assert.ok(size(usage) + 600 * missing < 256 * 1024, `${size(usage)} ${missing}`);
  assert.equal((await ask(601)).error?.code, "response_too_large");
  const bill = usagePorts(rows(600, 50), { owned: true });
  const billed = await inspectBilling(bill, context(), { ...cost, window: long });
  assert.equal(billed.data?.lines.length, 600, billed.error?.reason);
  assert.ok(size(billed) < 240 * 1024, `${size(billed)}`);
});
