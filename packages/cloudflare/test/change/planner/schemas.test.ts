import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ConnectorError, MAX_DOCUMENT_BYTES } from "@generatedart/cloudflare";
import {
  parseIntent,
  parsePlan,
  parseReceipt,
  planDigest,
  PlanJournal,
  planRef,
  type AttemptReceipt,
  type Plan,
} from "@generatedart/cloudflare/change/planner";

const examples = JSON.parse(readFileSync(new URL("examples.v1.json", import.meta.url), "utf8")) as {
  plan: Plan;
  receipt: AttemptReceipt;
};

type Loose = Record<string, unknown>;
const refused = (reason: RegExp) => (error: unknown) =>
  error instanceof ConnectorError && reason.test(error.reason);
/** A changed copy. The digest is right again, so only the change itself can be refused. */
const changed = (change: (plan: Loose & { steps: Loose[] }) => unknown) => {
  const { digest: _, ...copy } = structuredClone(examples.plan) as Plan & Loose;
  change(copy as never);
  return { ...copy, digest: planDigest(copy) };
};

void test("the examples of version 1 are accepted as they are", () => {
  assert.deepEqual(parsePlan(examples.plan), examples.plan);
  assert.deepEqual(parseIntent(examples.plan.intent), examples.plan.intent);
  assert.deepEqual(parseReceipt(examples.receipt), examples.receipt);
  assert.equal(examples.receipt.planRef, planRef(examples.plan.digest));
  assert.equal(examples.receipt.manifestDigest, examples.plan.manifestDigest);
});

void test("a plan with a missing, unknown or wrong part is refused", () => {
  for (const name of Object.keys(examples.plan)) {
    const { [name]: _, ...rest } = examples.plan as unknown as Loose;
    assert.throws(() => parsePlan(rest), refused(/required/), name);
  }
  const step = (values: Loose) => (plan: { steps: Loose[] }) =>
    Object.assign(plan.steps[0] ?? {}, values);
  const cases: [string, RegExp, Parameters<typeof changed>[0]][] = [
    ["extra field", /additionalProperties/, (p) => (p["token"] = "x")],
    ["extra field of a step", /additionalProperties/, step({ force: true })],
    ["other version", /version: const/, (p) => (p["version"] = 2)],
    ["no steps", /steps: minItems/, (p) => (p.steps = [])],
    ["unknown environment", /environment/, (p) => (p["environment"] = "staging")],
    ["unknown risk", /risk/, step({ risk: "SAFE" })],
    ["unknown class", /recoverability/, step({ recoverability: "undoable" })],
    ["time without milliseconds", /expiresAt/, (p) => (p["expiresAt"] = "2026-01-01T00:00:00Z")],
    ["no recovery", /recovery do not fit/, step({ recovery: null })],
    ["recovery that cannot be", /recovery do not fit/, step({ recoverability: "irreversible" })],
    ["no intent", /either an intent/, (p) => (p["intent"] = null)],
    ["intent and recovery", /either an intent/, (p) => (p["recovers"] = `pln_${"0".repeat(32)}`)],
    ["no start and two starts", /before/, step({ before: { digest: null, after: "x" } })],
    [
      "provider ID as alias",
      /provider ID/,
      step({ target: { ...examples.plan.steps[0]?.target, alias: "a".repeat(32) } }),
    ],
  ];
  for (const [name, reason, change] of cases) {
    assert.throws(() => parsePlan(changed(change)), refused(reason), name);
  }
  const other = { ...examples.plan, requestedBy: "agent:other" };
  assert.throws(() => parsePlan(other), refused(/digest is of another/));
  // Nothing like that gets into the journal either.
  const journal = new PlanJournal(":memory:");
  assert.throws(() => journal.save(other, 0), refused(/digest is of another/));
  assert.equal(journal.load("atlas", planRef(other.digest)), null);
  journal.close();
  const large = changed(
    (plan) => (plan["recoveryLimits"] = Array.from({ length: 1100 }, () => "x".repeat(1000))),
  );
  assert.ok(JSON.stringify(large).length > MAX_DOCUMENT_BYTES);
  assert.throws(() => parsePlan(large), refused(/too large/));
});

void test("a receipt with a missing, unknown or wrong part is refused", () => {
  const { receipt } = examples;
  for (const name of Object.keys(receipt)) {
    const { [name]: _, ...rest } = receipt as unknown as Loose;
    assert.throws(() => parseReceipt(rest), refused(/required/), name);
  }
  const [step] = receipt.steps;
  for (const [name, reason, change] of [
    ["extra field", /additionalProperties/, { note: "x" }],
    ["unknown status", /status: enum/, { status: "done" }],
    ["unknown state", /state: enum/, { steps: [{ ...step, state: "ok" }] }],
    ["unknown error", /errorCode/, { steps: [{ ...step, errorCode: "oops" }] }],
    ["another plan", /names two plans/, { planRef: `pln_${"0".repeat(32)}` }],
  ] as const) {
    assert.throws(() => parseReceipt({ ...receipt, ...change }), refused(reason), name);
  }
});
