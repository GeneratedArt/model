import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ConnectorError,
  HttpFailure,
  type HttpPort,
  type OperationClient,
} from "../../../src/core/contracts/index.ts";
import {
  certifyConnector,
  descriptorDigest,
  parseScope,
  planCertification,
  planProblems,
  type BorrowedQueue,
  type RealPorts,
  type ReadRestoration,
  restorationDigest,
  runReal,
  type Scope,
  TRIAL_STEPS,
  type TrialStep,
} from "../../../src/qualification/certification/index.ts";
import { publicSuite, PUBLIC_SUITE } from "../../../src/qualification/bench/index.ts";
import { accountByAlias } from "../../../src/qualification/mock/index.ts";
import { BUILDER, REVISION, World, permissionsOf, pin } from "./world.ts";

const facts = { revision: REVISION, preparedBy: BUILDER };
const OTHER = `sha256:${"9".repeat(64)}` as const;
const everyStep = (id: string) => Object.fromEntries(TRIAL_STEPS.map((step) => [step, [id]]));
const code = (wanted: string) => (error: unknown) =>
  error instanceof ConnectorError && error.code === wanted;

test("without a mode it is a synthetic run, and that opens no gate", async () => {
  const result = await certifyConnector({ suiteRef: PUBLIC_SUITE }, facts);
  assert.ok(result.mode === "mock");
  const { card } = result.evaluation;
  assert.equal(card.evidenceClass, "mock");
  assert.equal(card.suite.cases, publicSuite().cases.length);
  assert.equal(result.qualifiesLive, false);
});

test("a real mode that is not possible is refused, never replaced by a synthetic run", async () => {
  const ask = (request: object, options = {}) =>
    certifyConnector({ suiteRef: PUBLIC_SUITE, ...request }, facts, options);
  for (const mode of ["real_read", "dev_write", "production"] as const)
    await assert.rejects(ask({ mode, scopeRef: "trial.one" }), code("policy_denied"), mode);
  const world = new World();
  const real = world.ports();
  await assert.rejects(
    ask({ mode: "production", scopeRef: "trial.one" }, { real }),
    code("policy_denied"),
  );
  await assert.rejects(ask({ mode: "real_read" }, { real }), code("invalid_request"));
  await assert.rejects(ask({ mode: "live" }, { real }), code("invalid_request"));
  await assert.rejects(ask({ scopeRef: "trial.one" }, { real }), code("invalid_request"));
  world.owner = null;
  const refused = await ask({ mode: "real_read", scopeRef: "trial.one" }, { real: world.ports() });
  assert.ok(refused.mode === "real_read" && "refused" in refused.certification);
  assert.equal(world.sent, 0);
  assert.deepEqual(world.calls, ["decision:real_read"], "nothing was connected");
});

test("reads are compared with an independent source", async (t) => {
  const world = new World();
  const report = await world.report();
  assert.equal(report.state, "complete");
  assert.equal(report.stoppedBy, null);
  assert.deepEqual(
    report.samples.map(({ verdict }) => verdict),
    ["match", "match", "match", "match"],
  );
  assert.ok(report.operations.every(({ access }) => access === "worked"));
  assert.equal(report.requests.sent, world.sent, "counted at the network");
  assert.equal(world.mock.recorder.commits.length, 0);
  assert.deepEqual(world.stored, [report]);
  const text = JSON.stringify(report);
  for (const word of ["example.test", "mint-events", "Bearer", "strict", "a1fa"])
    assert.ok(!text.includes(word), word);
  t.diagnostic(`synthetic: 4 samples, ${String(world.sent)} requests`);
});

test("a rehearsal over fixtures is never real evidence, whatever its mode", async () => {
  for (const mode of ["real_read", "dev_write"] as const) {
    const report = await new World(mode).report();
    assert.equal(report.state, "complete");
    assert.equal(report.mode, mode);
    assert.equal(report.evidenceClass, "mock");
  }
  // The class follows from the network and from nothing that a caller says.
  const world = new World();
  world.synthetic = false;
  assert.equal((await world.report()).evidenceClass, "real_read");
  world.token = { status: "disabled" };
  world.onSend = () => {
    throw new HttpFailure(false);
  };
  assert.equal((await world.report()).state, "incomplete");
});

test("the plan is a dry run, and every line of it is part of the decision", () => {
  const world = new World();
  const plan = world.plan();
  assert.equal(world.sent, 0);
  assert.equal(plan.leastRequests, 5);
  assert.deepEqual(plan.approvalsNeeded, ["real_read"]);
  assert.deepEqual(planProblems(plan), []);
  const { operations } = new World("dev_write").plan();
  assert.equal(operations.find(({ id }) => id === "queues.delete")?.risk, "DESTRUCTIVE");
  assert.ok(plan.operations.every(({ sourceRevision }) => sourceRevision !== null));
  const { scope } = world;
  const changes: Partial<Scope>[] = [
    { accounts: ["alpha", "beta"] },
    { grant: { ...scope.grant, permissions: [...scope.grant.permissions, "Billing Read"] } },
    { window: { ...scope.window, until: "2026-01-01T02:00:00.000Z" } },
    { requestCap: 201 },
    { costCap: { micros: 1001, currency: "USD" } },
    { outputRef: "public.one" },
    { evidenceDigest: OTHER },
    { samples: scope.samples.map((one, at) => (at === 0 ? { ...one, limit: 21 } : one)) },
    { environment: "production" },
  ];
  const digests = changes.map((change) => new World().edit(change).plan().digest);
  digests.push(planCertification(scope, { ...facts, revision: "d".repeat(40) }).digest);
  assert.equal(new Set([plan.digest, ...digests]).size, changes.length + 2);
});

test("a scope that is unclear or wider than needed is refused", () => {
  const read = new World().scope;
  const write = new World("dev_write").scope;
  const [zones, records, queues, ssl] = read.samples;
  assert.ok(zones && records && queues && ssl);
  const wrong: [string, unknown][] = [
    ["an extra field", { ...read, approved: true }],
    ["another version", { ...read, schemaVersion: 2 }],
    ["a mock mode", { ...read, mode: "mock" }],
    ["production mode", { ...read, mode: "production" }],
    ["an ID for an alias", { ...read, accounts: ["A1FA0000"] }],
    ["no window", { ...read, window: { from: read.window.until, until: read.window.from } }],
    ["a long window", { ...read, window: { ...read.window, until: "2026-01-03T00:00:00.000Z" } }],
    ["no cap", { ...read, requestCap: 0 }],
    ["no evidence", { ...read, evidenceDigest: null }],
    ["no samples", { ...read, samples: [] }],
    ["one ID twice", { ...read, samples: [...read.samples, zones] }],
    ["an operation it never uses", { ...read, samples: [zones, records, ssl] }],
    [
      "another account",
      {
        ...read,
        samples: [{ ...zones, target: { ...zones.target, scope: "beta" } }, records, queues, ssl],
      },
    ],
    ["a list without a limit", { ...read, samples: [{ ...zones, limit: null }] }],
    ["a limit on a single thing", { ...read, samples: [{ ...ssl, limit: 5 }] }],
    [
      "a write among the reads",
      {
        ...read,
        operations: write.operations.slice(0, 1),
        samples: [{ ...queues, operationId: "queues.create", limit: null }],
      },
    ],
    [
      "a transport with one path",
      {
        ...{ ...write, operations: [{ id: "r2.objects.list", descriptorDigest: OTHER }] },
        trials: { ...write.trials, steps: everyStep("r2.objects.list") },
      },
    ],
    [
      "lent things in two accounts",
      {
        ...{ ...write, accounts: ["alpha", "beta"] },
        trials: { ...write.trials, disposable: ["workers/scripts/api"] },
      },
    ],
    [
      "lent things in two zones",
      { ...write, zones: ["a", "b"], trials: { ...write.trials, disposable: ["settings/ssl"] } },
    ],
    ["trials in production", { ...write, environment: "production" }],
    ["trials in preview", { ...write, environment: "preview" }],
    ["no trials", { ...write, trials: null }],
    ["trials without a restore", { ...write, trials: { ...write.trials, restoreEvidence: null } }],
    ["a step without operations", { ...write, trials: { ...write.trials, steps: {} } }],
    [
      "a step with a foreign operation",
      { ...write, trials: { ...write.trials, steps: everyStep("d1.databases.delete") } },
    ],
    [
      "an operation of no step",
      { ...write, trials: { ...write.trials, steps: everyStep("queues.create") } },
    ],
  ];
  const reasons = new Map([
    ["a long window", /at most a day/],
    ["no evidence", /nothing to compare with/],
    ["an operation it never uses", /more than the samples need/],
    ["another account", /outside the scope/],
    ["a list without a limit", /belongs to lists/],
    ["a limit on a single thing", /belongs to lists/],
    ["a write among the reads", /only reads/],
    ["a transport with one path", /only REST/],
    ["a step with a foreign operation", /not in the scope/],
    ["an operation of no step", /more than the trials need/],
    ["lent things in two accounts", /needs one account/],
    ["lent things in two zones", /needs one account/],
    ["trials in production", /not disposable/],
    ["trials in preview", /not disposable/],
  ]);
  for (const [what, input] of wrong)
    assert.throws(
      () => parseScope(input),
      (error) =>
        error instanceof ConnectorError && (reasons.get(what)?.test(error.message) ?? true),
      what,
    );
  assert.ok([...reasons.keys()].every((name) => wrong.some(([what]) => what === name)));
  assert.deepEqual(parseScope(write), write);
});

test("it does not start, and sends nothing, without everything in order", async () => {
  const cases: [string, (world: World) => void, string][] = [
    ["no decision", (w) => (w.owner = null), "not_approved:real_read"],
    ["its builder decides", (w) => (w.owner = { by: BUILDER }), "not_approved:real_read"],
    ["nobody decides", (w) => (w.owner = { by: "" }), "not_approved:real_read"],
    [
      "a decision on another plan",
      (w) => (w.owner = { planDigest: OTHER }),
      "not_approved:real_read",
    ],
    [
      "an old decision",
      (w) => (w.owner = { expiresAt: "2025-12-31T00:00:00.000Z" }),
      "not_approved:real_read",
    ],
    [
      "too early",
      (w) =>
        w.edit({ window: { from: "2026-01-01T00:30:00.000Z", until: "2026-01-01T01:00:00.000Z" } }),
      "outside_window",
    ],
    [
      "a changed answer",
      (w) => (w.evidence = { ...w.evidence, answers: { ssl: "off" } }),
      "evidence_changed",
    ],
    [
      "the builder's own evidence",
      (w) => {
        w.evidence = { ...w.evidence, by: BUILDER };
        w.seal();
      },
      "evidence_not_independent",
    ],
    [
      "old evidence",
      (w) => {
        w.evidence = { ...w.evidence, takenAt: "2025-12-24T23:59:59.999Z" };
        w.seal();
      },
      "evidence_out_of_date",
    ],
    [
      "evidence from the future",
      (w) => {
        w.evidence = { ...w.evidence, takenAt: "2026-01-01T00:00:00.001Z" };
        w.seal();
      },
      "evidence_out_of_date",
    ],
    [
      "evidence without a time",
      (w) => {
        w.evidence = { ...w.evidence, takenAt: "yesterday" };
        w.seal();
      },
      "evidence_out_of_date",
    ],
    ["too few requests", (w) => w.edit({ requestCap: 4 }), "request_cap_too_low"],
    [
      "a changed endpoint",
      (w) => {
        const [first, ...rest] = w.scope.operations;
        w.edit({ operations: [{ id: first?.id ?? "", descriptorDigest: OTHER }, ...rest] });
      },
      "operation_changed:zones.list",
    ],
    [
      "a grant that cannot be enough",
      (w) => w.edit({ grant: { ...w.scope.grant, permissions: ["Billing Read"] } }),
      "permission_missing:zones.list",
    ],
    [
      "a scope of another name",
      (w) => {
        const wrong = { ...w.scope, scopeRef: "trial.two" };
        w.loads = () => wrong;
      },
      "another_scope",
    ],
    ["an account nobody can resolve", (w) => (w.scopeIds = ["x"]), "scope_not_resolved"],
    ["a scope with a mistake", (w) => w.edit({ samples: [] }), "invalid_scope"],
  ];
  for (const [what, change, reason] of cases) {
    const world = new World();
    change(world);
    assert.equal(await world.refusal(), reason, what);
    assert.equal(world.sent, 0, what);
    assert.ok(!world.calls.includes("connect"), what);
    assert.deepEqual(world.stored, [], what);
  }
});

test("the token has to be the approved one", async () => {
  const cases: [string, World["token"], string][] = [
    ["disabled", { status: "disabled" }, "token_not_active"],
    ["unknown", { status: "unknown" }, "token_not_active"],
    ["of another account", { accountAlias: "beta" }, "wrong_account"],
    ["of an unknown account", { accountAlias: null }, "wrong_account"],
    ["under another grant", { grantRevision: "grant-2" }, "grant_changed"],
    ["with less", { permissions: [] }, "permission_missing"],
  ];
  const { permissions } = new World().scope.grant;
  cases.push(["with more", { permissions: [...permissions, "Zone Write"] }, "permission_too_wide"]);
  for (const [what, token, rule] of cases) {
    const world = new World();
    world.token = token;
    const report = await world.report();
    assert.equal(report.stoppedBy, rule, what);
    assert.equal(report.state, "incomplete", what);
    assert.equal(world.sent, 1, what);
    assert.ok(
      report.samples.every(({ verdict }) => verdict === "skipped"),
      what,
    );
    assert.ok(
      report.operations.every(({ access }) => access === "unknown"),
      what,
    );
  }
});

test("what changes on the way stops it before the next request", async () => {
  const after = (count: number, change: (world: World) => void) => {
    const world = new World();
    world.onSend = (sent) => {
      if (sent === count) change(world);
    };
    return world;
  };
  // Each request takes 20 ms.
  const late = new World().edit({
    window: { from: "2026-01-01T00:00:00.000Z", until: "2026-01-01T00:00:00.050Z" },
  });
  const cases: [string, World, string][] = [
    ["the decision is withdrawn", after(2, (w) => (w.owner = null)), "approval_withdrawn"],
    ["another commit runs", after(2, (w) => (w.revision = "d".repeat(40))), "revision_changed"],
    ["a request costs money", after(2, (w) => (w.cost = () => 1001)), "cost_cap"],
    ["nobody knows the cost", after(2, (w) => (w.cost = () => null)), "cost_unknown"],
    [
      "the token is revoked",
      after(6, (w) => (w.token = { status: "disabled" })),
      "token_not_active",
    ],
    [
      "the token can do more",
      after(6, (w) => (w.token = { permissions: [...w.scope.grant.permissions, "x"] })),
      "permission_too_wide",
    ],
    ["the window closes", late, "outside_window"],
    ["the cap is reached", new World().edit({ requestCap: 5 }), "request_cap"],
  ];
  for (const [what, world, rule] of cases) {
    const report = await world.report();
    assert.equal(report.stoppedBy, rule, what);
    assert.equal(report.state, "incomplete", what);
    assert.ok(report.requests.sent <= report.requests.cap, what);
    assert.equal(report.requests.sent, world.sent, what);
    assert.equal(report.samples.length, 4, "what was not read is still listed");
    if (!what.startsWith("the token"))
      assert.equal(report.samples.at(-1)?.verdict, "skipped", `${what}: nothing after it`);
    if (what === "the cap is reached")
      assert.equal(report.samples.at(-2)?.verdict, "skipped", "not even tried");
    if (what === "the window closes") assert.equal(world.sent, 3, "in the middle of a list");
  }
  const short = new World().edit({ requestCap: 5 });
  const samples = short.scope.samples.map((one) =>
    one.id === "records" ? { ...one, limit: 10 } : one,
  );
  const capped = await short.edit({ samples }).report();
  assert.equal(capped.stoppedBy, "request_cap");
  assert.equal(short.sent, 5, "also in the middle of a list");

  const cancel = new AbortController();
  const world = after(3, () => {
    cancel.abort();
  });
  const report = await world.report(cancel.signal);
  assert.equal(report.stoppedBy, "cancelled");
  assert.ok(world.sent <= 4);
  assert.ok(report.samples.some(({ verdict }) => verdict === "skipped"));
});

test("only the approved operations reach the network", async () => {
  const send = (method: "GET" | "POST" | "DELETE", url: string) => {
    const world = new World();
    const ports = world.ports();
    const connect = ports.connect.bind(ports);
    let tried = false;
    ports.connect = (scope, guard) => {
      let http: ReturnType<typeof guard> | undefined;
      const connection = connect(scope, (inner) => (http = guard(inner)));
      return connection.then((one) => ({
        ...one,
        client: {
          read: async () => {
            tried = true;
            const request = { url, method, headers: {}, body: null };
            await http?.send(request, new AbortController().signal);
            throw new Error("it got through");
          },
        },
      }));
    };
    return { world, ports, wasTried: () => tried };
  };
  const root = "https://api.cloudflare.com/client/v4";
  for (const [method, url] of [
    ["POST", `${root}/zones`],
    ["DELETE", `${root}/zones/x/dns_records/y`],
    ["GET", `${root}/accounts`],
    ["GET", `${root}/zones/x/dns_records/y/z`],
    ["GET", `${root}/zones/${"0".repeat(32)}/dns_records`],
    ["GET", `${root}/accounts/${accountByAlias("beta").id}/queues`],
    ["GET", `${root}/zones/../accounts`],
    ["GET", "https://api.cloudflare.example/client/v4/zones"],
    ["GET", "http://api.cloudflare.com/client/v4/zones"],
    ["GET", `${root}/zones/${new World().zoneId}/settings/..%2Fdns_records`],
    ["GET", `${root}/zones/${new World().zoneId}/settings/%252e`],
    ["GET", "nowhere"],
  ] as const) {
    const { world, ports, wasTried } = send(method, url);
    const request = { mode: "real_read", scopeRef: "trial.one", preparedBy: BUILDER } as const;
    const result = await runReal(request, ports);
    assert.ok("report" in result);
    assert.ok(wasTried());
    assert.equal(result.report.stoppedBy, "unexpected_request", `${method} ${url}`);
    assert.equal(result.report.requests.sent, 1);
    assert.equal(world.sent, 1, "only the check of the token");
  }
});

test("a difference, a gap and a refusal each keep their name", async () => {
  const wrong = new World();
  wrong.evidence = { ...wrong.evidence, answers: { ...wrong.evidence.answers, ssl: "full" } };
  wrong.seal();
  const failed = await wrong.report();
  assert.equal(failed.state, "failed");
  assert.equal(failed.samples.at(-1)?.verdict, "mismatch");

  const gap = new World();
  const { ssl: _, ...answers } = gap.evidence.answers;
  gap.evidence = { ...gap.evidence, answers };
  gap.seal();
  const open = await gap.report();
  assert.equal(open.state, "incomplete");
  assert.equal(open.samples.at(-1)?.verdict, "nothing_to_compare");

  for (const [fault, verdict, access] of [
    [{ kind: "forbidden" }, "denied", "denied"],
    [{ kind: "truncated_body" }, "failed", "unknown"],
    [{ kind: "not_found" }, "failed", "unknown"],
  ] as const) {
    const world = new World();
    world.mock.fault({ operation: "queues.list", fault, times: 9 });
    const report = await world.report();
    assert.equal(report.state, "incomplete", fault.kind);
    const found = report.samples.find(({ id }) => id === "queues");
    assert.equal(found?.verdict, verdict, fault.kind);
    const own = report.operations.find(({ id }) => id === "queues.list");
    assert.equal(own?.access, access, fault.kind);
    assert.equal(report.samples.at(-1)?.verdict, "match", "the others still count");
  }
});

test("an answer for which nothing was sent is no evidence", async () => {
  const world = new World();
  let first: unknown;
  world.change = (client) => ({
    read: async (context, call, signal) => {
      if (call.operationId !== "zones.list") return client.read(context, call, signal);
      first ??= await client.read(context, call, signal);
      return first as never;
    },
  });
  const { samples } = world.scope;
  const [zones] = samples;
  assert.ok(zones);
  world.edit({ samples: [...samples, { ...zones, id: "again" }] });
  world.evidence = {
    ...world.evidence,
    answers: { ...world.evidence.answers, again: ["alpha.example.test"] },
  };
  world.seal();
  const remembered = new World();
  remembered.checks = false;
  const unchecked = await remembered.report();
  assert.equal(unchecked.stoppedBy, "token_not_active");
  assert.equal(remembered.sent, 0);
  const silent = new World();
  silent.checks = silent.synthetic = false;
  assert.equal((await silent.report()).evidenceClass, "mock", "nothing real was asked");

  const report = await world.report();
  assert.equal(report.samples.find(({ id }) => id === "again")?.verdict, "failed");
  assert.equal(report.state, "incomplete");
});

test("trials: each step has a decision of its own, and nothing is left behind", async (t) => {
  const world = new World("dev_write");
  const before = JSON.stringify(world.mock.store.listLatest("queue", "alpha", ""));
  const report = await world.report();
  assert.equal(report.state, "complete");
  assert.equal(report.trials.length, 20);
  assert.ok(
    report.trials.every(({ steps }) => TRIAL_STEPS.every((step) => steps[step] === "done")),
  );
  assert.deepEqual(report.leftBehind, []);
  assert.equal(JSON.stringify(world.mock.store.listLatest("queue", "alpha", "")), before);
  assert.equal(world.mock.recorder.commits.length, 80);
  t.diagnostic(`synthetic: 20 trials, ${String(world.sent)} requests, 80 changes`);

  for (const missing of TRIAL_STEPS) {
    const strict = new World("dev_write");
    const ports = strict.ports();
    const decide = ports.decision.bind(ports);
    ports.decision = (digest, purpose) =>
      purpose === missing ? Promise.resolve(null) : decide(digest, purpose);
    const request = { mode: "dev_write", scopeRef: "trial.one", preparedBy: BUILDER } as const;
    const result = await runReal(request, ports);
    assert.ok("refused" in result);
    assert.equal(result.refused, `not_approved:${missing}`);
    assert.equal(strict.sent, 0);
  }
});

test("trials: after an uncertain step nothing else is sent", async () => {
  const uncertain = new World("dev_write");
  uncertain.mock.fault({
    ...{ operation: "queues.create", skip: 2 },
    fault: { kind: "commit_then_reset" },
  });
  const report = await uncertain.report();
  assert.equal(report.stoppedBy, "step_uncertain");
  assert.equal(report.state, "incomplete");
  assert.equal(report.trials.length, 3);
  assert.deepEqual(report.trials.at(-1)?.steps, {
    ...{ create: "unknown", deploy: "skipped", rollback: "skipped", cleanup: "skipped" },
  });
  assert.deepEqual(report.leftBehind, [3], "it was created although no answer came");
  assert.equal(uncertain.mock.recorder.requests.at(-1)?.operation, "queues.create");
});

test("trials: a failed step is cleaned up, and a failed cleanup stops everything", async () => {
  const failing = new World("dev_write");
  failing.mock.fault({ operation: "queues.update", fault: { kind: "conflict" } });
  const report = await failing.report();
  assert.equal(report.state, "failed");
  assert.deepEqual(report.trials[0]?.steps, {
    ...{ create: "done", deploy: "failed", rollback: "skipped", cleanup: "done" },
  });
  assert.deepEqual(report.leftBehind, []);

  const stuck = new World("dev_write");
  stuck.mock.fault({ operation: "queues.delete", fault: { kind: "conflict" } });
  const left = await stuck.report();
  assert.equal(left.stoppedBy, "cleanup_failed");
  assert.equal(left.state, "failed");
  assert.deepEqual(left.leftBehind, [1]);
  assert.equal(left.trials.length, 1);

  const withdrawn = new World("dev_write");
  withdrawn.onSend = (sent) => {
    if (sent === 2) withdrawn.owner = null;
  };
  const open = await withdrawn.report();
  assert.equal(open.stoppedBy, "approval_withdrawn");
  assert.deepEqual(open.leftBehind, [1], "said, and not removed without a decision");
});

test("a report that could not be kept is not complete", async () => {
  const world = new World();
  const ports = world.ports();
  ports.store = () => Promise.reject(new Error("disk full"));
  const request = { mode: "real_read", scopeRef: "trial.one", preparedBy: BUILDER } as const;
  const result = await runReal(request, ports);
  assert.ok("report" in result);
  assert.equal(result.report.stoppedBy, "output_failed");
  assert.equal(result.report.state, "incomplete");
});

/** The parts of a run that a host could misuse. */
function opened(world: World, changes: Partial<RealPorts> = {}) {
  const ports = { ...world.ports(), ...changes };
  const connect = ports.connect.bind(ports);
  const held: { wrap?: (http: HttpPort) => HttpPort; http?: HttpPort } = {};
  let trial: (step: TrialStep, trial: number) => Promise<unknown> = () => Promise.resolve();
  ports.connect = async (scope, guard) => {
    held.wrap = guard;
    const connection = await connect(scope, (inner) => (held.http = guard(inner)));
    return {
      ...connection,
      trial: async (step, number, signal) => {
        await trial(step, number);
        return connection.trial?.(step, number, signal) ?? "unknown";
      },
    };
  };
  const send = async (method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: object) => {
    const response = await held.http?.send(
      {
        ...{ url: `https://api.cloudflare.com/client/v4${path}`, method },
        headers: {
          authorization: world.mock.authorization("alpha-dev"),
          "content-type": "application/json",
        },
        body: body === undefined ? null : JSON.stringify(body),
      },
      new AbortController().signal,
    );
    const parts: Uint8Array[] = [];
    for await (const part of response?.body ?? []) parts.push(part);
    return response?.status;
  };
  return {
    ...{ held, send },
    before: (run: typeof trial) => (trial = run),
    run: async () => {
      const { mode, scopeRef } = world.scope;
      const result = await runReal({ mode, scopeRef, preparedBy: BUILDER }, ports);
      assert.ok("report" in result, "it started");
      return result.report;
    },
  };
}
const refusedByGuard = (error: unknown) => error instanceof HttpFailure && !error.sent;
const QUEUES = `/accounts/${accountByAlias("alpha").id}/queues`;

test("a real port that sends nothing does not make a synthetic run real", async () => {
  const world = new World();
  const { held, run } = opened(world);
  let isWrapped = false;
  world.onSend = () => {
    if (isWrapped) return;
    isWrapped = true;
    held.wrap?.({ synthetic: false, send: () => Promise.reject(new HttpFailure(false)) });
  };
  const report = await run();
  assert.equal(report.state, "complete");
  assert.equal(report.evidenceClass, "mock");
  assert.equal(report.requests.real, 0);
});

test("a run cannot use a synthetic and a real provider together", async () => {
  for (const synthetic of [true, false]) {
    const world = new World();
    world.synthetic = synthetic;
    const { held, run } = opened(world);
    let sent = 0;
    world.change = (client) => ({
      read: async (context, call, signal) => {
        const other = held.wrap?.({
          synthetic: !synthetic,
          send: () => Promise.reject(new HttpFailure(((sent += 1), true))),
        });
        const url = "https://api.cloudflare.com/client/v4/zones";
        await assert.rejects(
          async () =>
            other?.send(
              { url, method: "GET", headers: {}, body: null },
              new AbortController().signal,
            ),
          refusedByGuard,
        );
        return client.read(context, call, signal);
      },
    });
    const report = await run();
    assert.equal(report.stoppedBy, "mixed_networks");
    assert.equal(report.state, "incomplete");
    assert.equal(sent, 0);
    assert.equal(report.requests.real, synthetic ? 0 : report.requests.sent);
  }
});

test("an answer that calls itself synthetic is no real evidence, and real requests still show", async () => {
  const world = new World();
  world.synthetic = false;
  assert.equal((await world.report()).evidenceClass, "real_read");
  const relabelled = new World();
  relabelled.synthetic = false;
  relabelled.change = (client) => ({
    read: async <T>(...[context, call, signal]: Parameters<OperationClient["read"]>) => {
      const outcome = await client.read<T>(context, call, signal);
      if (call.operationId !== "queues.list") return outcome;
      return { ...outcome, provenance: { ...outcome.provenance, evidenceClass: "synthetic" } };
    },
  });
  const report = await relabelled.report();
  assert.equal(report.evidenceClass, "mock");
  assert.equal(report.requests.real, report.requests.sent);
  assert.ok(report.requests.real > 0);
});

test("after the run the port is closed, however it ended", async () => {
  for (const mode of ["real_read", "dev_write"] as const)
    for (const stops of [false, true]) {
      const world = new World(mode);
      if (stops) world.token = { status: "disabled" };
      const { run, send } = opened(world);
      const report = await run();
      assert.equal(report.state, stops ? "incomplete" : "complete");
      const { sent } = world;
      const { length } = world.mock.recorder.commits;
      await assert.rejects(send("GET", QUEUES), refusedByGuard);
      await assert.rejects(send("POST", QUEUES, { queue_name: "late" }), refusedByGuard);
      await assert.rejects(send("GET", `/accounts/x/tokens/verify`), refusedByGuard);
      assert.equal(world.sent, sent, mode);
      assert.equal(world.mock.recorder.commits.length, length);
    }
});

test("a decision that is withdrawn stops a list and a step in the middle", async () => {
  const world = new World();
  const samples = world.scope.samples.map((one) =>
    one.id === "records" ? { ...one, limit: 5 } : one,
  );
  world.edit({ samples });
  world.onSend = (sent) => {
    if (sent === 3) world.owner = null;
  };
  const report = await world.report();
  assert.equal(report.stoppedBy, "approval_withdrawn");
  assert.equal(world.sent, 4, "the page that was under way, and no other");

  const costly = new World().edit({ samples });
  costly.cost = (sent) => sent * 300;
  const capped = await costly.report();
  assert.equal(capped.stoppedBy, "cost_cap");
  assert.equal(costly.sent, 4, "it was over the cap after the fourth");
});

test("trials: a step sends only its own operations, and only to what the trial made", async () => {
  const seeded = new World().mock.store.listLatest("queue", "alpha", "")[0]?.key ?? "";
  assert.notEqual(seeded, "");
  type Send = ReturnType<typeof opened>["send"];
  const made = (world: World, name: string) =>
    world.mock.store
      .listLatest("queue", "alpha", "")
      .find(({ document }) => document["queue_name"] === name)?.key ?? "none";
  const cases: [string, TrialStep, number, (send: Send, world: World) => Promise<unknown>][] = [
    ["a delete while creating", "create", 1, (send) => send("DELETE", `${QUEUES}/${seeded}`)],
    ["a foreign delete in the cleanup", "cleanup", 1, (s) => s("DELETE", `${QUEUES}/${seeded}`)],
    ["a foreign change", "deploy", 1, (s) => s("PATCH", `${QUEUES}/${seeded}`, { settings: {} })],
    ["a second one in the cleanup", "cleanup", 1, (s) => s("POST", QUEUES, { queue_name: "x" })],
    [
      "its own, too early",
      "deploy",
      1,
      (send, world) => send("DELETE", `${QUEUES}/${made(world, "cert-1")}`),
    ],
  ];
  for (const [what, at, number, act] of cases) {
    const world = new World("dev_write");
    const { before, run, send } = opened(world);
    let tried = false;
    before(async (step, trial) => {
      if (step !== at || trial !== number) return;
      tried = true;
      await act(send, world);
    });
    const report = await run();
    assert.ok(tried, what);
    assert.equal(report.stoppedBy, "unexpected_request", what);
    assert.equal(report.state, "incomplete", what);
    const left = world.mock.store.listLatest("queue", "alpha", "");
    assert.ok(
      left.some(({ key }) => key === seeded),
      what,
    );
    assert.deepEqual(report.leftBehind, [1], "somebody has to look");
  }
});

test("borrowed queue settings need independently verified restoration", async (t) => {
  for (const effect of [
    "restored",
    "changed",
    "missing",
    "stale",
    "foreign",
    "withdrawn",
    "unsupported",
    "delete",
    "wrong preflight",
  ] as const) {
    await t.test(effect, async () => {
      const world = new World("dev_write");
      const { trials } = world.scope;
      const seeded = world.mock.store.listLatest("queue", "alpha", "")[0];
      assert.ok(seeded && trials);
      const path = `${QUEUES}/${seeded.key}`;
      const by = "human:restoration-witness";
      const queue: BorrowedQueue = {
        projection: "queue-settings/v1",
        address: `/client/v4${path}`,
        settings: { delivery_delay: 0, delivery_paused: false, message_retention_period: 345_600 },
      };
      const restoreEvidence = restorationDigest(by, [queue]);
      world.edit({
        trials: { ...trials, count: 1, restoreEvidence, disposable: [`queues/${seeded.key}`] },
      });
      const readRestoration: ReadRestoration = (query) => {
        if (query.phase === "after" && effect === "missing") return Promise.resolve(null);
        const current = world.mock.store
          .listLatest("queue", "alpha", "")
          .find(({ key }) => key === seeded.key);
        const live = current?.document["settings"] as BorrowedQueue["settings"] | undefined;
        assert.ok(live);
        const wrong = query.phase === "before" && effect === "wrong preflight";
        const foreign = query.phase === "after" && effect === "foreign";
        const stale = query.phase === "after" && effect === "stale";
        const address = foreign
          ? `/client/v4/accounts/${accountByAlias("beta").id}/queues/${seeded.key}`
          : queue.address;
        const settings = wrong ? { ...live, delivery_delay: 1 } : live;
        return Promise.resolve({
          ...query,
          by,
          observedAt: new Date(world.clock.now() - (stale ? 1 : 0)).toISOString(),
          queues: [{ ...queue, address, settings }],
        });
      };
      const { before, run, send } = opened(world, { readRestoration });
      before(async (step) => {
        if (step === "deploy") {
          if (effect === "delete") return send("DELETE", path);
          if (effect === "unsupported")
            return send("PATCH", path, {
              settings: { message_retention_period: 7200, destination: { account_id: "other" } },
            });
          await send("PATCH", path, { settings: { message_retention_period: 7200 } });
          if (effect === "withdrawn") world.owner = null;
        }
        if (step === "rollback" && effect !== "changed")
          await send("PATCH", path, { settings: { message_retention_period: 345_600 } });
        return undefined;
      });
      const report = await run();
      assert.equal(report.requests.real, 0);
      if (effect === "wrong preflight") {
        assert.equal(report.stoppedBy, "restoration_unverified");
        assert.equal(world.mock.recorder.commits.length, 0);
        return;
      }
      if (effect === "delete" || effect === "unsupported") {
        // The authorized trial's new queue is the only commit.
        assert.equal(report.stoppedBy, "unexpected_request");
        assert.equal(world.mock.recorder.commits.length, 1);
        return;
      }
      const state =
        effect === "restored" ? "restored" : effect === "changed" ? "changed" : "unverified";
      assert.equal(
        report.state,
        state === "restored" ? "complete" : state === "changed" ? "failed" : "incomplete",
      );
      assert.deepEqual(report.leftBehind, state === "restored" ? [] : [1]);
      const evidence = report.trials[0]?.restoration;
      assert.ok(evidence);
      assert.equal(evidence.before, restoreEvidence);
      assert.equal(evidence.state, state);
      assert.deepEqual(evidence.touched, [
        { address: queue.address, fields: ["message_retention_period"] },
      ]);
      assert.equal(evidence.after === restoreEvidence, state === "restored");
      if (effect === "withdrawn") assert.equal(report.stoppedBy, "approval_withdrawn");
    });
  }
});

test("trials: what stays in a lent Worker for good is counted in the report", async () => {
  const world = new World("dev_write");
  const { trials, grant } = world.scope;
  assert.ok(trials);
  const deploy = [...trials.steps.deploy, "workers.deployments.create"];
  const steps = { ...trials.steps, deploy };
  const ids = [...new Set(Object.values(steps).flat())];
  world.edit({
    operations: pin(ids),
    grant: { ...grant, permissions: permissionsOf(ids) },
    trials: { ...trials, count: 2, steps, disposable: ["workers/scripts/gallery-api"] },
  });
  const [newest] = world.mock.store.listLatest("worker_version", "alpha", "gallery-api").reverse();
  const versions = [{ version_id: newest?.document["id"], percentage: 100 }];
  const { before, run, send } = opened(world);
  before(async (step) => {
    const path = `/accounts/${accountByAlias("alpha").id}/workers/scripts/gallery-api/deployments`;
    if (step === "deploy")
      assert.equal(await send("POST", path, { strategy: "percentage", versions }), 200);
  });
  const report = await run();
  assert.equal(report.state, "complete");
  assert.deepEqual(report.lasting, { "workers.deployments.create": 2 });
});

test("trials: a cleanup that only says it is done has failed", async () => {
  const world = new World("dev_write");
  const ports = world.ports();
  const connect = ports.connect.bind(ports);
  ports.connect = async (scope, guard) => {
    let http: HttpPort | undefined;
    const connection = await connect(scope, (inner) => (http = guard(inner)));
    return {
      ...connection,
      trial: async (step, trial, signal) => {
        if (step !== "cleanup") return connection.trial?.(step, trial, signal) ?? "unknown";
        const url = `https://api.cloudflare.com/client/v4/accounts/${accountByAlias("alpha").id}/tokens/verify`;
        const headers = { authorization: world.mock.authorization("alpha-dev") };
        await http?.send({ url, method: "GET", headers, body: null }, signal);
        return "done";
      },
    };
  };
  const request = { mode: "dev_write", scopeRef: "trial.one", preparedBy: BUILDER } as const;
  const result = await runReal(request, ports);
  assert.ok("report" in result);
  assert.equal(result.report.stoppedBy, "cleanup_failed");
  assert.equal(result.report.state, "failed");
  assert.deepEqual(result.report.leftBehind, [1]);
});

test("trials: a create that failed and still made something is left behind", async () => {
  const world = new World("dev_write");
  const { before, run, send } = opened(world);
  before(async (step) => {
    if (step === "create") await send("POST", QUEUES, { queue_name: "cert-1" });
  });
  const report = await run();
  assert.equal(report.trials[0]?.steps.create, "failed", "the name was taken by then");
  assert.ok(report.leftBehind.includes(1));
});

test("trials: a decision covers its own step only, also while the step is running", async () => {
  const world = new World("dev_write");
  const ports = world.ports();
  const decide = ports.decision.bind(ports);
  let isWithdrawn = false;
  ports.decision = (digest, purpose) =>
    isWithdrawn && purpose === "deploy" ? Promise.resolve(null) : decide(digest, purpose);
  const connect = ports.connect.bind(ports);
  ports.connect = async (scope, guard) => {
    const connection = await connect(scope, guard);
    return {
      ...connection,
      trial: (step, trial, signal) => {
        isWithdrawn = step === "deploy";
        return connection.trial?.(step, trial, signal) ?? Promise.resolve("unknown");
      },
    };
  };
  const request = { mode: "dev_write", scopeRef: "trial.one", preparedBy: BUILDER } as const;
  const result = await runReal(request, ports);
  assert.ok("report" in result);
  assert.equal(result.report.stoppedBy, "approval_withdrawn");
  assert.equal(world.mock.recorder.commits.length, 1, "created, and then nothing");
});

test("trials: after the last step only the token can be checked", async () => {
  const world = new World("dev_write");
  const { trials } = world.scope;
  assert.ok(trials);
  const ids = [...world.scope.operations.map(({ id }) => id), "queues.list"];
  world.edit({
    operations: ids.map((id) => ({ id, descriptorDigest: descriptorDigest(id) })),
    trials: {
      ...{ ...trials, count: 1 },
      steps: { ...trials.steps, cleanup: ["queues.delete", "queues.list"] },
    },
  });
  const { send, run } = opened(world);
  let isLate = false;
  world.onSend = (sent) => {
    if (sent !== 5) return;
    isLate = true;
    void send("GET", QUEUES).catch(() => undefined);
  };
  const report = await run();
  assert.ok(isLate);
  assert.equal(report.stoppedBy, "unexpected_request");
});

test("a run that is cancelled while the host answers sends nothing more", async () => {
  const world = new World();
  const cancel = new AbortController();
  world.cost = (sent) => {
    if (sent === 2) cancel.abort();
    return 0;
  };
  const report = await world.report(cancel.signal);
  assert.equal(report.stoppedBy, "cancelled");
  assert.equal(world.sent, 2);

  // The same for a step that does not listen to the signal.
  const trial = new World("dev_write");
  const second = new AbortController();
  let asked = 0;
  trial.cost = (sent) => {
    if (sent === 1 && ++asked === 2) second.abort();
    return 0;
  };
  assert.equal((await trial.report(second.signal)).stoppedBy, "cancelled");
  assert.equal(trial.mock.recorder.commits.length, 0);
});

test("the end of a run cancels what a host still has under way", async () => {
  const world = new World("dev_write");
  const ports = world.ports();
  const connect = ports.connect.bind(ports);
  let seen: AbortSignal | undefined;
  ports.connect = async (scope, guard) => {
    const connection = await connect(scope, guard);
    return {
      ...connection,
      trial: (step, trial, signal) => {
        seen = signal;
        return connection.trial?.(step, trial, signal) ?? Promise.resolve("unknown");
      },
    };
  };
  await runReal({ mode: "dev_write", scopeRef: "trial.one", preparedBy: BUILDER }, ports);
  assert.equal(seen?.aborted, true);
});
