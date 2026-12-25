import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "@generatedart/contracts";
import {
  requestDigest,
  type JsonObject,
  type MutationCall,
  type Outcome,
} from "@generatedart/cloudflare";
import { fixtureContext } from "@generatedart/cloudflare/core/fixtures";
import { ok, queueRef, refused, setup } from "./provider.ts";

const code = (outcome: Outcome<unknown>) => outcome.error?.code ?? null;
const deadline = "2026-01-01T00:00:10.000Z";
const context = fixtureContext({ deadline });
type World = ReturnType<typeof setup>;

const operationId = "queues.update";
const body: JsonObject = { settings: { delivery_delay: 5 } };
const proposed = { operationId, target: queueRef, params: {}, body, files: [] };
const call: MutationCall = {
  ...{ ...proposed, proposed, beforeDigest: null },
  approval: {
    approvalRef: "approval-1",
    binding: {
      ...{ planDigest: sha256("plan"), projectKey: "atlas", requestedBy: "agent:fixture" },
      ...{ environment: "development", risk: "DEV_WRITE" },
      steps: [{ operationId, target: queueRef, requestDigest: requestDigest(proposed) }],
      ...{ policyRevision: "policy-1", grantRevision: "grant-1", expiresAt: deadline },
    },
  },
};
const calls = {
  read: (w: World) => w.read("queues.get", queueRef, {}, context),
  change: (w: World) => w.clock.drive(w.client.mutate(context, call)),
};

/** The process is busy for so long that no timer had a chance to run. */
const busyUntil = (w: World, at: string) => {
  w.clock.now = () => Date.parse(at);
};

void test("nothing is sent after the deadline, even if its timer did not run", async () => {
  for (const [name, start] of Object.entries(calls)) {
    for (const where of ["policy", "signer"] as const) {
      for (const [at, isSent] of [
        ["2026-01-01T00:00:09.999Z", true],
        [deadline, false],
        ["2026-01-01T00:00:30.000Z", false],
      ] as const) {
        const w = setup();
        w.http.answers.push(ok({}));
        // The first question comes before anything is prepared, the second one right before sending.
        let asked = 0;
        w.authorizer.rule = () => {
          if (where === "policy" && (asked += 1) === 2) busyUntil(w, at);
          return true;
        };
        w.broker.onSign = () => {
          if (where === "signer") busyUntil(w, at);
        };
        const outcome = await start(w);
        const what = `${name}, ${where}, ${at}`;
        assert.equal(w.http.requests.length, isSent ? 1 : 0, what);
        assert.equal(code(outcome), isSent ? null : "deadline_exceeded", what);
        assert.equal(w.clock.pending, 0, what);
      }
    }
  }
});

void test("a signature is not asked for after the deadline", async () => {
  for (const start of Object.values(calls)) {
    const w = setup();
    let asked = 0;
    let signed = 0;
    w.authorizer.rule = () => {
      if ((asked += 1) === 2) busyUntil(w, deadline);
      return true;
    };
    w.broker.onSign = () => (signed += 1);
    assert.equal(code(await start(w)), "deadline_exceeded");
    assert.equal(signed, 0);
  }
});

void test("a policy that never answers does not hold a call", async () => {
  for (const [name, start] of Object.entries(calls)) {
    // For a read the third question is about handing the answer over.
    for (const silent of name === "read" ? [1, 2, 3] : [1, 2]) {
      const w = setup();
      w.http.answers.push(ok({}));
      const authorize = w.authorizer.authorize.bind(w.authorizer);
      let asked = 0;
      w.authorizer.authorize = (request) =>
        (asked += 1) === silent ? new Promise(() => undefined) : authorize(request);
      const outcome = await start(w);
      assert.equal(code(outcome), "deadline_exceeded", `${name} ${silent}`);
      assert.equal(outcome.data, null);
      assert.equal(w.http.requests.length, silent === 3 ? 1 : 0);
      assert.equal(w.clock.now(), Date.parse(deadline));
      assert.equal(w.clock.pending, 0);
    }
  }
});

void test("a retry waits between half of the step and the whole step", async () => {
  for (const [random, waited] of [
    [0, 250 + 500],
    [0.5, 375 + 750],
    [1, 500 + 1000],
  ] as const) {
    const w = setup({}, undefined, () => random);
    const start = w.clock.now();
    w.http.answers.push(refused(503), refused(503), ok({}));
    assert.equal((await calls.read(w)).status, "ok");
    assert.equal(w.clock.now() - start, waited);
  }
});
