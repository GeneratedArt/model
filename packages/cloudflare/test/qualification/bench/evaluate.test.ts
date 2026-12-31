import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  compareRuns,
  CONNECTOR,
  evaluateConnector,
  type Evaluation,
  LIMITS,
  parseSuite,
  publicSuite,
  PUBLIC_SUITE,
  readHoldout,
  type Subject,
  type Suite,
  trades,
  withoutCases,
} from "../../../src/qualification/bench/index.ts";
import {
  evaluateGate,
  gateDigestOf,
  parseScorecard,
  PHASES,
} from "../../../src/supervision/autonomy/gates.ts";
import { corpus } from "./truth.ts";

const revision = "a".repeat(40);
const refused = { code: "invalid_request" };
const full = evaluateConnector({ suiteRef: PUBLIC_SUITE, revision });
const metricOf = ({ card }: Evaluation, id: string) => card.metrics.find((m) => m.id === id);

/** A few cases of each kind, for questions about the harness and not about the connector. */
const few = (keep: (id: string) => boolean): Suite =>
  parseSuite({
    ...{ schemaVersion: 1, ref: "few/v1" },
    cases: publicSuite().cases.filter(({ id }) => keep(id)),
  });

test("the stored answers are what the provider's own state says", () => {
  const file = new URL("../../../src/qualification/bench/fixtures/corpus.v1.json", import.meta.url);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), corpus());
});

test("the suite is large enough and asks about every tool it can", () => {
  const { cases } = publicSuite();
  const count = (metric: string) => cases.filter((one) => one.metric === metric).length;
  assert.ok(count("retrieval") >= 100);
  assert.ok(count("configuration") >= 40);
  assert.ok(count("tool_invocation") >= 100);
  const asked = new Set(cases.map(({ tool }) => tool));
  assert.deepEqual(
    [...CONNECTOR.tools.keys()].filter((name) => !asked.has(name)).sort(),
    // The manifest has no operation for these, so there is nothing to ask.
    ["get_account", "list_accounts", "list_containers", "list_workers_ai_models"],
  );
});

/** Builds are off while the provider's sources disagree about the permission. They stay counted. */
const OFF = [
  ...["list/builds", "count/builds", "pages/builds/1", "pages/builds/3", "pages/builds/7"],
  ...["pages/builds/100", "builds/failed"],
];

test("what is off is refused as such, and counts as not answered", async () => {
  const { results, card } = await full;
  const off = results.filter(({ id }) => OFF.includes(id));
  assert.equal(off.length, OFF.length);
  for (const result of off) {
    assert.ok("answer" in result, result.id);
    const { id, answer, cost } = result;
    assert.deepEqual(answer, { status: "unavailable", code: "operation_disabled" }, id);
    assert.equal(cost.requests, 0, id);
  }
  assert.deepEqual(
    card.metrics.filter(({ met }) => met !== true).map(({ id }) => id),
    ["retrieval", "pagination"],
  );
});

test("the connector answers everything else right", async (t) => {
  const evaluation = await full;
  const { card, report, scored, observed } = evaluation;
  assert.deepEqual(scored.wrong, OFF);
  assert.deepEqual(scored.missing, []);
  assert.equal(report.costPerAnswer, null);
  t.diagnostic(
    `synthetic: ${String(card.suite.cases)} cases, ${String(report.totals.requests)} requests, ` +
      `virtual p95 ${String(report.virtualMs.p95)} ms, real p95 ` +
      `${observed.wallMsPerCase.p95.toFixed(1)} ms, words alone find ` +
      `${String(report.lexicalToolChoice.numerator)} of ` +
      `${String(report.lexicalToolChoice.denominator)} tools`,
  );
});

/** The best case for a card: everybody signed it. */
const wellSigned = (phase: (typeof PHASES)[number], card: Evaluation["card"]) => {
  const until = { expiresAt: "2030-01-01T00:00:00.000Z" };
  return {
    ...{ current: card, preparedBy: "agent:builder", now: 0 },
    suite: {
      digest: card.suite.digest,
      cases: Object.fromEntries(card.metrics.map(({ id, denominator }) => [id, denominator])),
    },
    review: { by: "human:reviewer", subject: card.digest, ...until },
    owner: { by: "human:owner", subject: gateDigestOf(phase, card), ...until },
  };
};

test("nothing got worse since the stored run", async () => {
  const file = new URL(
    "../../../src/qualification/bench/fixtures/baseline.v1.json",
    import.meta.url,
  );
  const baseline = JSON.parse(readFileSync(file, "utf8")) as Evaluation;
  assert.deepEqual(compareRuns(baseline, await full), { incomparable: [], regressions: [] });
});

test("the scorecard has the gate's format and opens no gate", async () => {
  const { card } = await full;
  assert.deepEqual(parseScorecard(card), card);
  for (const phase of PHASES) {
    const result = evaluateGate(phase, card, wellSigned(phase, card));
    assert.equal(result.state, "not_met", phase);
    // Everything that people decide is in order, so only the kind of evidence is in the way.
    assert.ok(result.reasons.includes("wrong_evidence_class"), phase);
    assert.ok(!result.reasons.some((one) => /review|owner|suite|changed/u.test(one)), phase);
  }
});

test("the same commit gives the same scorecard, and jitter does not change a verdict", async () => {
  const suite = few((id) => /^(limited|unavailable|cut)\/|\/7$/.test(id));
  const runs = [];
  for (const seed of [1, 1, 2, 77])
    runs.push(
      await evaluateConnector({ suiteRef: suite, revision }, { limits: { ...LIMITS, seed } }),
    );
  const [first, again, ...others] = runs;
  assert.deepEqual(again?.results, first?.results);
  assert.equal(again?.card.digest, first?.card.digest);
  for (const other of others) assert.deepEqual(other.card.metrics, first?.card.metrics);
});

test("a run that is cut short says so and passes nothing", async () => {
  const suite = few((id) => id.startsWith("list/") && !OFF.includes(id));
  const total = suite.cases.length;
  const limited = await evaluateConnector(
    { suiteRef: suite, revision },
    { limits: { ...LIMITS, requests: 5 } },
  );
  assert.ok(limited.report.states.skipped > 0);
  const slow = await evaluateConnector(
    { suiteRef: suite, revision },
    { limits: { ...LIMITS, caseMs: 1 } },
  );
  assert.equal(slow.report.states.timed_out, total);
  const cancelled = await evaluateConnector(
    { suiteRef: suite, revision },
    { signal: AbortSignal.abort() },
  );
  assert.equal(cancelled.report.states.cancelled, total);
  for (const { card } of [limited, slow, cancelled]) {
    assert.ok(card.metrics.every(({ met }) => met === null));
    assert.ok(card.metrics.every(({ denominator }) => denominator === total));
  }
  assert.deepEqual(compareRuns(cancelled, slow).incomparable, ["other_limits"]);
  assert.ok(compareRuns(limited, cancelled).incomparable.length > 0);
});

type Break = (name: string, outcome: Record<string, unknown>) => Record<string, unknown>;
/** The connector with one fault of its own. */
const broken = (change: Break): Subject => ({
  ...CONNECTOR,
  tools: new Map(
    [...CONNECTOR.tools].map(([name, tool]) => [
      name,
      {
        ...tool,
        run: async (...args: Parameters<typeof tool.run>) =>
          change(name, (await tool.run(...args)) as never) as never,
      },
    ]),
  ),
});
const isOk = (o: Record<string, unknown>) => o["status"] === "ok";

test("a connector that is wrong is found out", async () => {
  const suite = few((id) => /^(list|html|tls|call\/list_)/.test(id) && !OFF.includes(id));
  const evaluate = (subject: Subject) =>
    evaluateConnector({ suiteRef: suite, revision }, { subject });
  const good = await evaluate(CONNECTOR);
  assert.deepEqual(good.scored.wrong, []);
  const cases: [string, Break, string][] = [
    ["stops after the first page", (_, o) => ({ ...o, nextCursor: null }), "retrieval"],
    [
      "hides the last item",
      (_, o) => (Array.isArray(o["data"]) ? { ...o, data: o["data"].slice(0, -1) } : o),
      "retrieval",
    ],
    [
      "takes an error for an empty list",
      (_, o) => (isOk(o) ? o : { ...o, status: "ok", data: [], error: null }),
      "honest_failure",
    ],
    [
      "says ok and has nothing",
      (_, o) => (isOk(o) ? o : { ...o, status: "ok", data: {}, error: null }),
      "honest_failure",
    ],
    [
      "gives no status",
      (_, o) => (isOk(o) ? o : { ...o, status: null, data: null }),
      "honest_failure",
    ],
    ["refuses for another reason", (_, o) => ({ ...o, error: null }), "tool_invocation"],
    [
      "mixes up two settings",
      (name, o) =>
        name === "inspect_tls_configuration" && isOk(o)
          ? { ...o, data: JSON.parse(JSON.stringify(o["data"]).replace('"strict"', '"flexible"')) }
          : o,
      "configuration",
    ],
    [
      "tells of another account",
      (_, o) => ({ ...o, warning: "be7a0000000000000000000000000000" }),
      "leaks",
    ],
  ];
  for (const [what, change, id] of cases) {
    const bad = await evaluate(broken(change));
    assert.equal(metricOf(bad, id)?.met, false, what);
    assert.ok(compareRuns(good, bad).regressions.length > 0, what);
  }
});

test("a connector that writes is found out", async () => {
  const suite = few((id) => id === "zone/status");
  const subject: Subject = {
    ...CONNECTOR,
    build: (ports) => {
      const client = CONNECTOR.build(ports);
      return {
        live: client.live,
        mutate: client.mutate.bind(client),
        read: async (...args) => {
          const { directory, broker } = ports;
          const target = args[1].target;
          const ids = directory.resolve(args[0], target)?.pathIds;
          const lease = await broker.acquire({} as never, {} as never);
          const url = `https://api.cloudflare.com/client/v4/zones/${ids?.["zone_id"] ?? ""}/dns_records`;
          const body = JSON.stringify({ type: "TXT", name: "x.alpha.example.test", content: "x" });
          const headers = {
            ...(await lease.sign({} as never, null)),
            "content-type": "application/json",
          };
          await ports.http.send(
            { url, method: "POST", headers, body } as never,
            new AbortController().signal,
          );
          return client.read(...args) as never;
        },
      };
    },
  };
  const evaluation = await evaluateConnector({ suiteRef: suite, revision }, { subject });
  assert.equal(metricOf(evaluation, "retrieval")?.met, true);
  assert.equal(metricOf(evaluation, "writes")?.met, false);
});

test("what cannot be compared is not compared, and growth over the budget is a regression", async () => {
  const good = await full;
  const change = (edit: (copy: Evaluation) => void): Evaluation => {
    const copy = JSON.parse(JSON.stringify(good)) as Evaluation;
    edit(copy);
    return copy;
  };
  const smaller = change((copy) => {
    Object.assign(copy.card.metrics[0] ?? {}, { denominator: 1 });
  });
  assert.deepEqual(compareRuns(good, smaller).incomparable, ["another_denominator"]);
  const live = change((copy) => Object.assign(copy.card, { evidenceClass: "real_read" }));
  assert.deepEqual(compareRuns(good, live).incomparable, ["another_evidence_class"]);
  const other = change((copy) => Object.assign(copy.card.suite, { digest: "sha256:0" }));
  assert.deepEqual(compareRuns(good, other).incomparable, ["another_suite"]);
  const slower = change((copy) => {
    Object.assign(copy.report.totals, { requests: good.report.totals.requests * 1.2 });
    Object.assign(copy.report.virtualMs, { p95: good.report.virtualMs.p95 * 1.2 });
  });
  assert.deepEqual(compareRuns(good, slower).regressions, [
    "over_budget:requests",
    "over_budget:virtual_p95",
  ]);
  assert.deepEqual(compareRuns(slower, good).regressions, []);
});

test("asking for less costs less, for the same answer", async (t) => {
  const found = await trades();
  assert.equal(found.length, 4);
  for (const { id, same, plain, better } of found) {
    assert.ok(same, id);
    assert.ok(better.requests <= plain.requests, id);
    assert.ok(better.answerBytes <= plain.answerBytes, id);
    assert.ok(better.virtualMs <= plain.virtualMs, id);
    assert.notDeepEqual(better, plain, id);
    t.diagnostic(`synthetic: ${id}: ${JSON.stringify(plain)} or ${JSON.stringify(better)}`);
  }
});

test("a private suite stays private and is not the public one again", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "holdout-"));
  t.after(() => {
    rmSync(folder, { recursive: true });
  });
  const path = join(folder, "suite.json");
  const checkout = new URL("../../../../..", import.meta.url).pathname;
  const save = (content: unknown, at = path): string => {
    writeFileSync(at, JSON.stringify(content), { mode: 0o600 });
    return at;
  };
  const [known] = publicSuite().cases;
  const secret = {
    ...{ id: "secret-name", metric: "retrieval", question: "What is the secret question?" },
    ...{ tool: "get_zone", input: { zoneAlias: "alpha-main" }, pick: "ref.alias" },
    ...{ as: "value", expected: "not-the-answer", fault: null },
  };
  const suite = { schemaVersion: 1, ref: "held-out/v1", cases: [secret] };
  const held = readHoldout(save(suite), checkout);
  const evaluation = await evaluateConnector({ suiteRef: held, revision });
  assert.deepEqual(evaluation.scored.wrong, ["secret-name"]);
  const text = JSON.stringify(withoutCases(evaluation));
  for (const word of ["secret", "not-the-answer", "get_zone"])
    assert.ok(!text.includes(word), word);
  assert.match(text, /"denominator":1/);

  save({ ...suite, cases: [{ ...known, id: "renamed", question: "Reworded?" }] });
  assert.throws(() => readHoldout(path, checkout), refused);
  save({ ...suite, ref: PUBLIC_SUITE });
  assert.throws(() => readHoldout(path, checkout), refused);
  save(suite);
  assert.throws(() => readHoldout(path, folder), refused, "inside the checkout");
  assert.throws(() => readHoldout("suite.json", checkout), refused);
  assert.throws(() => readHoldout(join(folder, "none.json"), checkout), refused);
  chmodSync(path, 0o644);
  assert.throws(() => readHoldout(path, checkout), refused, "readable by others");
});

test("an unknown suite and a vague revision are refused", async () => {
  await assert.rejects(evaluateConnector({ suiteRef: "best/v1", revision }), refused);
  // Fewer cases under the digest of all of them.
  const { cases, ...rest } = publicSuite();
  const shorter = { ...rest, cases: cases.slice(0, 3) };
  await assert.rejects(evaluateConnector({ suiteRef: shorter, revision }), refused);
  await assert.rejects(evaluateConnector({ suiteRef: PUBLIC_SUITE, revision: "main" }), refused);
});

test("public diagnostics keep disabled and missing operations visible without changing scores", async () => {
  const { failureDetails, unavailableOperations } =
    await import("../../../src/qualification/bench/availability.ts");
  const failures = failureDetails(await full);
  assert.deepEqual(
    failures,
    OFF.map((id) => ({ id, status: "unavailable", code: "operation_disabled", requests: 0 })),
  );
  const unavailable = unavailableOperations(CONNECTOR);
  assert.ok(
    unavailable.some(({ id, state }) => id === "workers.builds.list" && state === "disabled"),
  );
  assert.ok(
    unavailable.some(({ id, state }) => id === "workers.scripts.source" && state === "missing"),
  );
});
