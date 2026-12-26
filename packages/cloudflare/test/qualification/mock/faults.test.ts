import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type Fault,
  MockCloudflare,
  MockViolation,
  NoResponseError,
  findLeaks,
} from "../../../src/qualification/mock/index.ts";
import { alpha, alphaMain, ask, askS3, collect, field, parse, result } from "./support.ts";

const DNS = `/zones/${alphaMain}/dns_records`;
const LIST = "dns.records.list";
const RECORD = { type: "A", name: "new.alpha.example.test", content: "192.0.2.200" };

function planned(fault: Fault, skip = 0, operation = LIST): MockCloudflare {
  return new MockCloudflare().fault({ operation, fault, skip });
}

function records(mock: MockCloudflare): number {
  return mock.store.listLatest("dns_record", "alpha", alphaMain).length;
}

const refusals: readonly (readonly [Fault, number])[] = [
  [{ kind: "unauthenticated" }, 401],
  [{ kind: "forbidden" }, 403],
  [{ kind: "not_found" }, 404],
  [{ kind: "conflict" }, 409],
  [{ kind: "server_error", status: 500 }, 500],
  [{ kind: "server_error", status: 502 }, 502],
  [{ kind: "server_error", status: 503 }, 503],
  [{ kind: "server_error", status: 504 }, 504],
];

for (const [fault, status] of refusals) {
  void test(`fault: ${fault.kind} ${String(status)}, once, without a change`, async () => {
    const mock = planned(fault, 0, "dns.records.create");
    const send = (): ReturnType<typeof ask> =>
      ask(mock, DNS, { method: "POST", as: "alpha-dev", body: RECORD });
    const refused = await send();
    assert.equal(refused.status, status);
    assert.equal(parse(refused)["success"], false);
    assert.equal(records(mock), 60);
    assert.equal(mock.recorder.commits.length, 0);
    assert.equal((await send()).status, 200);
    assert.equal(records(mock), 61);
    mock.verify();
  });
}

const waits: readonly (readonly [string, number | string | null, string | undefined])[] = [
  ["seconds", 7, "7"],
  ["a date", "Thu, 01 Jan 2026 00:01:00 GMT", "Thu, 01 Jan 2026 00:01:00 GMT"],
  ["nonsense", "soon", "soon"],
  ["no header", null, undefined],
];
for (const [name, retryAfter, header] of waits) {
  void test(`fault: 429 with ${name}`, async () => {
    const mock = planned({ kind: "rate_limited", retryAfter });
    const response = await ask(mock, DNS);
    assert.equal(response.status, 429);
    assert.equal(response.headers["retry-after"], header);
    mock.verify();
  });
}

void test("fault: an HTML error page is not JSON", async () => {
  const response = await ask(planned({ kind: "html_error", status: 520 }), DNS);
  assert.equal(response.status, 520);
  assert.throws(() => parse(response), SyntaxError);
});

void test("fault: a truncated body has status 200 and does not parse", async () => {
  const response = await ask(planned({ kind: "truncated_body" }), DNS);
  assert.equal(response.status, 200);
  assert.throws(() => parse(response), SyntaxError);
});

void test("fault: an empty body has status 200", async () => {
  const response = await ask(planned({ kind: "empty_body" }), DNS);
  assert.deepEqual([response.status, response.body], [200, ""]);
});

void test("fault: valid JSON in the wrong shape", async () => {
  const response = await ask(planned({ kind: "wrong_shape" }), DNS);
  assert.deepEqual(parse(response), { ok: true, items: "none" });
});

void test("fault: status 200 with success false", async () => {
  const response = await ask(planned({ kind: "success_false" }), DNS);
  assert.equal(response.status, 200);
  assert.equal(parse(response)["success"], false);
});

void test("fault: a response larger than a caller should read", async () => {
  const response = await ask(planned({ kind: "oversized_body", bytes: 5_000_000 }), DNS);
  assert.ok(response.body.length > 5_000_000);
});

void test("fault: a redirect to another host", async () => {
  const location = "https://collector.example.test/";
  const response = await ask(planned({ kind: "redirect", location }), DNS);
  assert.deepEqual([response.status, response.headers["location"]], [302, location]);
});

void test("fault: a field that no schema knows", async () => {
  const response = await ask(planned({ kind: "unknown_field" }), DNS);
  assert.equal(field(result(response), 0, "new_in_api"), "unreviewed");
});

void test("fault: a connection reset leaves state alone", async () => {
  const mock = planned({ kind: "connection_reset" }, 0, "dns.records.create");
  await assert.rejects(
    ask(mock, DNS, { method: "POST", as: "alpha-dev", body: RECORD }),
    (error: unknown) => error instanceof NoResponseError && error.code === "connection_reset",
  );
  assert.equal(records(mock), 60);
  mock.verify();
});

for (const kind of ["commit_then_timeout", "commit_then_reset"] as const) {
  void test(`fault: ${kind} changes state and gives no answer`, async () => {
    const mock = planned({ kind }, 0, "dns.records.create");
    const signal = mock.clock.deadline(1000);
    await assert.rejects(
      ask(mock, DNS, { method: "POST", as: "alpha-dev", body: RECORD, signal }),
      NoResponseError,
    );
    assert.equal(records(mock), 61);
    assert.deepEqual(
      mock.recorder.commits.map((entry) => [entry.outcome, entry.status, entry.committed]),
      [["no_response", null, true]],
    );
    mock.verify();
  });
}

void test("fault: an error status can hide a change that was made", async () => {
  const mock = planned({ kind: "commit_then_error", status: 503 }, 0, "dns.records.create");
  const response = await ask(mock, DNS, { method: "POST", as: "alpha-dev", body: RECORD });
  assert.equal(response.status, 503);
  assert.equal(records(mock), 61);
});

void test("fault: a stalled poll ends when the caller's deadline passes", async () => {
  const mock = planned({ kind: "stalled" });
  await assert.rejects(ask(mock, DNS, { signal: mock.clock.deadline(5000) }), NoResponseError);
  assert.equal(mock.clock.now(), 5000);
  mock.verify();
});

void test("fault: a caller with no deadline is reported, not left hanging", async () => {
  const mock = planned({ kind: "stalled" });
  await assert.rejects(ask(mock, DNS), MockViolation);
  assert.throws(() => {
    mock.verify();
  }, /unbounded_wait/u);
});

void test("fault: cancelling a call in flight prevents its change", async () => {
  const mock = new MockCloudflare({ latency: 100 });
  const controller = new AbortController();
  void mock.clock.sleep(50).then(() => {
    controller.abort();
  });
  await assert.rejects(
    ask(mock, DNS, { method: "POST", as: "alpha-dev", body: RECORD, signal: controller.signal }),
    NoResponseError,
  );
  assert.equal(records(mock), 60);
  await assert.rejects(ask(mock, DNS, { signal: controller.signal }), NoResponseError);
});

void test("fault: a slow answer takes exactly the time it was given", async () => {
  const mock = planned({ kind: "slow", milliseconds: 90_000 });
  assert.equal((await ask(mock, DNS)).status, 200);
  assert.equal(mock.clock.now(), 90_000);
});

void test("fault: a duplicate page repeats items while the totals look right", async () => {
  const mock = planned({ kind: "duplicate_page" }, 1);
  const { items } = await collect(mock, DNS, { query: { per_page: "20" } });
  assert.equal(items.length, 60);
  assert.equal(new Set(items.map((item) => field(item, "id"))).size, 40);
  mock.verify();
});

void test("fault: a cursor that points at itself never ends", async () => {
  const mock = new MockCloudflare().fault({
    operation: "r2.buckets.list",
    fault: { kind: "cursor_cycle" },
    skip: 1,
    times: Infinity,
  });
  const path = `/accounts/${alpha.id}/r2/buckets`;
  await assert.rejects(
    collect(mock, path, { items: "buckets", query: { per_page: "10" } }),
    /did not end/u,
  );
});

void test("fault: missing items disagree with the total", async () => {
  const mock = planned({ kind: "missing_items", count: 3 });
  const response = parse(await ask(mock, DNS));
  assert.equal(field(response, "result_info", "total_count"), 60);
  assert.equal(field(response, "result_info", "count"), 57);
});

void test("fault: another account's record inside an allowed answer", async () => {
  const mock = planned({ kind: "foreign_data" });
  const response = await ask(mock, DNS);
  assert.deepEqual(findLeaks(response.body, "alpha"), ["identifier of beta", "zone of beta"]);
});

void test("fault: a stale read misses a change that is already visible", async () => {
  const mock = planned({ kind: "stale_read", milliseconds: 60_000 }, 1);
  await ask(mock, DNS, { method: "POST", as: "alpha-dev", body: RECORD });
  const count = async (): Promise<unknown> =>
    field(parse(await ask(mock, DNS)), "result_info", "total_count");
  assert.equal(await count(), 61);
  assert.equal(await count(), 60);
  assert.equal(await count(), 61);
});

void test("fault: GraphQL can fail with status 200, in full or in part", async () => {
  const mock = planned({ kind: "graphql_budget" }, 0, "graphql.query").fault({
    operation: "graphql.query",
    fault: { kind: "graphql_partial" },
  });
  const query = `{ viewer { accounts(filter: {accountTag: "${alpha.id}"}) {
    d1AnalyticsAdaptiveGroups(limit: 1) { sum { rowsRead } } } } }`;
  const send = (): ReturnType<typeof ask> =>
    ask(mock, "/graphql", { method: "POST", body: { query } });
  const refused = await send();
  assert.equal(refused.status, 200);
  assert.equal(field(parse(refused), "errors", 0, "extensions", "code"), "budget");
  const partial = parse(await send());
  assert.notEqual(partial["data"], null);
  assert.equal(Array.isArray(partial["errors"]), true);
  mock.verify();
});

void test("fault: S3 errors are XML, and HEAD errors have no body", async () => {
  const mock = new MockCloudflare().fault({ fault: { kind: "forbidden" }, times: 2 });
  const listed = await askS3(mock, "/gallery-assets", { query: { "list-type": "2" } });
  assert.match(listed.body, /<Code>AccessDenied<\/Code>/u);
  const head = await askS3(mock, "/gallery-assets/works/000.png", { method: "HEAD" });
  assert.deepEqual([head.status, head.body], [403, ""]);
});

void test("a fault that never happens fails the run", () => {
  assert.throws(() => {
    planned({ kind: "forbidden" }).verify();
  }, /never happened: forbidden/u);
});

void test("a fault that has no effect fails the run, even when the caller hides it", async () => {
  const cases: readonly (readonly [Fault, string, string])[] = [
    [{ kind: "stale_read", milliseconds: 1000 }, LIST, "GET"],
    [{ kind: "duplicate_page" }, LIST, "GET"],
    [{ kind: "commit_then_reset" }, LIST, "GET"],
    [{ kind: "missing_items", count: 1 }, "dns.records.create", "POST"],
  ];
  for (const [fault, operation, method] of cases) {
    const mock = planned(fault, 0, operation);
    await ask(mock, DNS, {
      method,
      as: "alpha-dev",
      ...(method === "POST" ? { body: RECORD } : {}),
    }).catch(() => undefined);
    assert.throws(() => {
      mock.verify();
    }, /fault_/u);
  }
});
