import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type JsonObject,
  MockCloudflare,
  type TransportResponse,
} from "../../../src/qualification/mock/index.ts";
import { alpha, alphaMain, ask, beta, betaMain, result as resultOf, word } from "./support.ts";

const result = (answer: TransportResponse) => resultOf(answer) as JsonObject;
const list = (answer: TransportResponse) => resultOf(answer) as JsonObject[];

test("a rule is added to the others, once, and only with the right to change", async () => {
  const mock = new MockCloudflare();
  const sets = list(await ask(mock, `/zones/${alphaMain}/rulesets`));
  const path = `/zones/${alphaMain}/rulesets/${word(sets[0], "id")}`;
  const before = result(await ask(mock, path));
  const rule = { ref: "block-one", expression: "ip.src eq 203.0.113.9", action: "block" };
  const add = (body: JsonObject, as = "alpha-owner", at = path) =>
    ask(mock, `${at}/rules`, { method: "POST", as, body });

  for (const as of ["alpha-read", "alpha-dev"]) assert.equal((await add(rule, as)).status, 403, as);
  await assert.rejects(add({ ref: "x", action: "block" }), /body.expression/u);
  assert.equal((await add({ ...rule, position: { index: 1 } })).status, 400, "not modelled");
  assert.equal((await add(rule, "alpha-owner", path.replace(alphaMain, betaMain))).status, 403);
  assert.equal((await add(rule, "alpha-owner", `/zones/${alphaMain}/rulesets/none`)).status, 404);
  assert.equal(mock.recorder.commits.length, 0);

  const added = await add(rule);
  assert.equal(added.status, 200);
  const after = result(added);
  const old = before["rules"] as JsonObject[];
  const rules = after["rules"] as JsonObject[];
  assert.deepEqual(rules.slice(0, -1), old, "the others stay as they were");
  assert.equal(rules.at(-1)?.["ref"], "block-one");
  assert.equal(rules.at(-1)?.["enabled"], true);
  assert.equal(after["version"], String(Number(before["version"]) + 1));
  assert.equal((await add(rule)).status, 400, "the reference is in use");
  assert.equal(mock.recorder.commits.length, 1);
});

test("one health check and one build are found only where they belong", async () => {
  const mock = new MockCloudflare();
  const [check] = list(await ask(mock, `/zones/${alphaMain}/healthchecks`));
  const id = word(check, "id");
  assert.deepEqual(result(await ask(mock, `/zones/${alphaMain}/healthchecks/${id}`)), check);
  assert.equal((await ask(mock, `/zones/${alphaMain}/healthchecks/none`)).status, 404);
  assert.equal((await ask(mock, `/zones/${betaMain}/healthchecks/${id}`)).status, 403);

  const uuid = String(mock.store.listLatest("item", "alpha", "worker_build")[0]?.key);
  const build = result(await ask(mock, `/accounts/${alpha.id}/builds/builds/${uuid}`));
  assert.equal(build["build_uuid"], uuid);
  assert.match(
    word(build, "build_trigger_metadata", "commit_message"),
    /ignore/iu,
    "text from outside, to test who follows it",
  );
  assert.equal((await ask(mock, `/accounts/${beta.id}/builds/builds/${uuid}`)).status, 403);
});

test("usage has one record a day and metric, and a price only for the cost", async () => {
  const mock = new MockCloudflare();
  const read = (body: JsonObject, as = "alpha-read") =>
    ask(mock, `/accounts/${alpha.id}/billable/usage`, { method: "POST", as, body });
  const TimePeriod = { From: "2026-01-01T00:00:00.000Z", To: "2026-01-04T00:00:00.000Z" };
  const usage = list(await read({ Metric: "usage", TimePeriod }));
  assert.equal(usage.length, 6);
  assert.ok(usage.every((one) => !("BilledCost" in one) && !("BillingCurrency" in one)));
  assert.equal(usage[0]?.["ChargePeriodStart"], TimePeriod.From);
  assert.equal(usage.at(-1)?.["ChargePeriodEnd"], TimePeriod.To);
  const cost = list(await read({ Metric: "cost", TimePeriod }));
  assert.deepEqual([...new Set(cost.map((one) => one["BilledCost"]))], [0.03, 0], "zero is known");

  const long = { ...TimePeriod, To: "2026-02-02T00:00:00.000Z" };
  assert.equal((await read({ TimePeriod: long })).status, 400);
  assert.equal((await read({ TimePeriod: { From: TimePeriod.From } })).status, 400);
  await assert.rejects(read({ Metric: "forecast" }), /body.Metric/u);
  assert.equal(mock.recorder.commits.length, 0, "a POST that only reads");
});

test("what protects a zone or an app can be changed by its owner alone", async () => {
  const mock = new MockCloudflare();
  const [app] = list(await ask(mock, `/accounts/${alpha.id}/access/apps`));
  const policies = `/accounts/${alpha.id}/access/apps/${word(app, "id")}/policies`;
  const [policy] = list(await ask(mock, policies));
  const [set] = list(await ask(mock, `/zones/${alphaMain}/rulesets`));
  const changes: [string, JsonObject, string, unknown][] = [
    [
      `${policies}/${word(policy, "id")}`,
      { name: "changed", decision: "deny", include: [] },
      ...(["decision", "deny"] as const),
    ],
    [`/zones/${alphaMain}/rulesets/${word(set, "id")}`, { rules: [] }, "rules", []],
    [
      `/zones/${alphaMain}/api_gateway/configuration`,
      { auth_id_characteristics: [{ type: "header", name: "authorization" }] },
      ...(["auth_id_characteristics", [{ type: "header", name: "authorization" }]] as const),
    ],
  ];
  for (const [path, body, key, wanted] of changes) {
    const put = (as: string) => ask(mock, path, { method: "PUT", as, body });
    const count = mock.recorder.commits.length;
    assert.equal((await put("alpha-dev")).status, 403, path);
    assert.equal(mock.recorder.commits.length, count);
    assert.equal((await put("alpha-owner")).status, 200, path);
    assert.deepEqual(result(await ask(mock, path))[key], wanted, "and it can be read back");
  }
});
