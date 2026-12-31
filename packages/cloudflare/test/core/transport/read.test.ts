import assert from "node:assert/strict";
import { test } from "node:test";
import { ConnectorError } from "@generatedart/cloudflare/core/contracts";
import type { ErrorCode, Outcome } from "@generatedart/cloudflare";
import {
  CREDENTIAL_CANARY,
  fixtureContext,
  fixtureRef,
} from "@generatedart/cloudflare/core/fixtures";
import { MANIFEST } from "@generatedart/cloudflare/core/operations";
import {
  createManifest,
  SELECTIONS,
  UPSTREAM,
  S3_OPERATIONS,
  type ManifestEntry,
} from "@generatedart/cloudflare/core/operations";
import {
  ACCOUNT_ID,
  accountRef,
  bucketRef,
  ok,
  queueRef,
  refused,
  setup,
  SIBLING_ID,
  zoneRef,
  type Answer,
} from "./provider.ts";
import { matchBaseline } from "../fixtures/baseline.ts";

const code = (outcome: Outcome<unknown>) => outcome.error?.code ?? null;
const numbers = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => ({ id: from + i }));
/** Answers like a provider that has `total` items and honours page and size. */
const paged =
  (total: number, info = true, largest = 1000) =>
  ({ url }: { url: string }) => {
    const query = new URL(url).searchParams;
    const size = Math.min(Number(query.get("per_page")), largest);
    const page = Number(query.get("page"));
    const items = numbers(1, total).slice((page - 1) * size, page * size);
    return ok(items, info ? { page, per_page: size, count: items.length, total_count: total } : {});
  };

void test("a read sends exactly the reviewed request and says where the answer came from", async () => {
  const { http, read, audit, authorizer, clock } = setup();
  http.answers.push(ok({ queue_name: "render" }));
  const outcome = await read("queues.get", queueRef);
  assert.equal(outcome.status, "ok");
  assert.deepEqual(outcome.data, { queue_name: "render" });
  const [request] = http.requests;
  assert.equal(request?.method, "GET");
  assert.equal(
    request.url,
    `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/queues/queue-1`,
  );
  assert.deepEqual(outcome.provenance, {
    ...{ ...outcome.provenance, operationId: "queues.get", evidenceClass: "synthetic" },
    ...{ requests: 1, providerRequestId: "ray-1", manifestDigest: MANIFEST.digest },
    operationVersion: MANIFEST.get("queues.get").descriptor.version,
  });
  for (const event of audit.events) {
    const { projectKey, operationId, policyRevision, grantRevision, evidenceClass } = event;
    assert.deepEqual(
      [projectKey, operationId, policyRevision, grantRevision, evidenceClass],
      ["atlas", "queues.get", "policy-1", "grant-1", "synthetic"],
    );
    // The receipt and the answer say the same about where the operation is defined.
    assert.equal(event.operationVersion, outcome.provenance.operationVersion);
    assert.equal(event.manifestDigest, outcome.provenance.manifestDigest);
  }
  // Before sending, for the request, and before the answer is handed over.
  assert.equal(authorizer.asked.length, 3);
  assert.deepEqual(
    audit.events.map(({ kind, status }) => [kind, status]),
    [
      ["decision", "pending"],
      ["result", "ok"],
    ],
  );
  assert.equal(clock.pending, 0);
});

void test("nothing private reaches an outcome or a receipt", async () => {
  for (const answer of [ok({}), refused(403), refused(500), "lost"] as Answer[]) {
    const { http, read, audit } = setup({ attempts: 1 });
    http.answers.push(answer);
    const outcome = await read("queues.get", queueRef);
    const seen = JSON.stringify([outcome, audit.events]);
    for (const secret of [CREDENTIAL_CANARY, ACCOUNT_ID, "queue-1", "canary-message"]) {
      assert.ok(!seen.includes(secret), secret);
    }
  }
});

void test("what is not allowed sends nothing and asks for no credential", async () => {
  type Env = ReturnType<typeof setup>;
  const cases: [string, ErrorCode, (env: Env) => Promise<Outcome<unknown>>][] = [
    [
      "policy refuses",
      "policy_denied",
      ({ authorizer, read }) => {
        authorizer.rule = () => false;
        return read("queues.get", queueRef);
      },
    ],
    [
      "policy throws",
      "policy_denied",
      ({ authorizer, read }) => {
        authorizer.rule = () => {
          throw new Error("down");
        };
        return read("queues.get", queueRef);
      },
    ],
    [
      "policy answers with something truthy",
      "policy_denied",
      ({ authorizer, read }) => {
        authorizer.rule = () => "yes" as never;
        return read("queues.get", queueRef);
      },
    ],
    [
      "a context from a tool",
      "policy_denied",
      ({ client }) =>
        client.read({ ...fixtureContext() }, { operationId: "queues.get", target: queueRef }),
    ],
    [
      "another environment",
      "policy_denied",
      ({ read }) => read("queues.get", { ...queueRef, environment: "production" }),
    ],
    ["a change", "policy_denied", ({ read }) => read("queues.update", queueRef)],
    ["an unknown operation", "invalid_request", ({ read }) => read("queues.purge", queueRef)],
    [
      "an operation that is off",
      "operation_disabled",
      ({ read }) => read("accounts.list", accountRef),
    ],
    ["another kind", "invalid_request", ({ read }) => read("queues.get", bucketRef)],
    [
      "a list for something inside the scope",
      "invalid_request",
      ({ read }) => read("queues.list", { ...accountRef, scopeAlias: "other" }),
    ],
    ["a list of another scope", "invalid_request", ({ read }) => read("queues.list", zoneRef)],
    [
      "a provider ID",
      "invalid_request",
      ({ read }) => read("queues.get", { ...queueRef, alias: ACCOUNT_ID }),
    ],
    [
      "an unknown parameter",
      "invalid_request",
      ({ read }) => read("d1.databases.list", accountRef, { params: { sql: "SELECT 1" } }),
    ],
    [
      "a paging parameter",
      "invalid_request",
      ({ read }) => read("queues.list", accountRef, { params: { per_page: 500 } }),
    ],
    ["no items", "invalid_request", ({ read }) => read("queues.list", accountRef, { limit: 0 })],
    ["too many", "invalid_request", ({ read }) => read("queues.list", accountRef, { limit: 101 })],
    [
      "a limit for one thing",
      "invalid_request",
      ({ read }) => read("queues.get", queueRef, { limit: 1 }),
    ],
    [
      "a forged cursor",
      "cursor_invalid",
      ({ read }) => read("queues.list", accountRef, { cursor: "A".repeat(60) }),
    ],
    [
      "a deadline that passed",
      "deadline_exceeded",
      ({ read }) =>
        read("queues.get", queueRef, {}, fixtureContext({ deadline: "2026-01-01T00:00:00.000Z" })),
    ],
    [
      "a cancelled call",
      "cancelled",
      ({ read }) => read("queues.get", queueRef, {}, fixtureContext(), AbortSignal.abort()),
    ],
    [
      "no place for receipts",
      "audit_unavailable",
      ({ audit, read }) => {
        audit.broken = true;
        return read("queues.get", queueRef);
      },
    ],
  ];
  for (const [name, expected, run] of cases) {
    const env = setup();
    const outcome = await run(env);
    assert.equal(code(outcome), expected, name);
    assert.equal(outcome.data, null, name);
    assert.equal(env.http.requests.length, 0, name);
    assert.equal(env.broker.acquired, 0, name);
    assert.equal(env.clock.pending, 0, name);
  }
});

void test("a resource of another project cannot be told from one that does not exist", async () => {
  const mine = setup();
  const theirs = fixtureContext({ projectKey: "borealis" });
  const [a, b] = [
    await mine.read("queues.get", queueRef, {}, theirs),
    await mine.read("queues.get", fixtureRef({ kind: "queue", alias: "nothing" }), {}, theirs),
  ];
  assert.deepEqual(a, b);
  assert.equal(code(a), "policy_denied");
  mine.http.answers.push(ok([], { total_count: 0 }));
  await mine.read("queues.list", accountRef, {}, theirs);
  assert.deepEqual(
    mine.http.requests.map(({ url }) => url.includes(SIBLING_ID)),
    [true],
  );
});

void test("each provider status has its own meaning", async () => {
  for (const [status, expected, requests] of [
    [301, "redirect_refused", 1],
    [400, "provider_rejected", 1],
    [401, "unauthorized", 1],
    [403, "forbidden", 1],
    [404, "not_found", 1],
    [409, "conflict", 1],
    [422, "provider_rejected", 1],
    [429, "rate_limited", 3],
    [500, "provider_unavailable", 3],
    [503, "provider_unavailable", 3],
  ] as const) {
    const { http, read } = setup();
    http.onSend = () => refused(status, { location: "https://example.test/" });
    const outcome = await read("queues.get", queueRef);
    assert.equal(code(outcome), expected);
    assert.equal(http.requests.length, requests, String(status));
    assert.equal(outcome.provenance.requests, requests);
    if (status === 403)
      assert.match(outcome.error?.reason ?? "", /status 403, provider codes 10000/);
  }
});

void test("a transient failure is retried after a growing pause", async () => {
  const { http, read, clock } = setup();
  const times: number[] = [];
  const start = clock.now();
  const answers: Answer[] = [{ status: 502, body: "<html>" }, "lost", ok({})];
  http.onSend = () => {
    times.push(clock.now() - start);
    return answers.shift() ?? "lost";
  };
  assert.equal((await read("queues.get", queueRef)).status, "ok");
  assert.deepEqual(times, [0, 500, 1500]);
});

void test("the provider's wait is kept, as seconds and as a date", async () => {
  for (const [value, wait] of [
    ["7", 7000],
    ["Thu, 01 Jan 2026 00:00:09 GMT", 9000],
    ["Wed, 31 Dec 2025 23:59:00 GMT", 0],
    ["soon", 1000],
  ] as const) {
    const { http, read, clock } = setup();
    const times: number[] = [];
    const start = clock.now();
    http.onSend = () => {
      times.push(clock.now() - start);
      return times.length === 1 ? refused(429, { "retry-after": value }) : ok({});
    };
    assert.equal((await read("queues.get", queueRef)).status, "ok");
    assert.deepEqual(times, [0, wait], value);
  }
});

void test("a wait that is too long or outlasts the deadline is reported and not slept", async () => {
  for (const [seconds, deadline] of [
    ["31", "2026-01-01T00:10:00.000Z"],
    ["20", "2026-01-01T00:00:10.000Z"],
  ] as const) {
    const { http, read, clock } = setup();
    const start = clock.now();
    http.answers.push(refused(429, { "retry-after": seconds }));
    const outcome = await read("queues.get", queueRef, {}, fixtureContext({ deadline }));
    assert.equal(code(outcome), "rate_limited");
    assert.equal(outcome.error?.retryAfterMs, Number(seconds) * 1000);
    assert.equal(outcome.error.retry, "later");
    assert.equal(clock.now(), start);
  }
});

void test("one 429 holds back every call with that credential and scope", async () => {
  const { http, client, clock } = setup();
  const times: number[] = [];
  const start = clock.now();
  http.onSend = () => {
    times.push(clock.now() - start);
    return times.length === 1 ? refused(429, { "retry-after": "5" }) : ok({});
  };
  const call = { operationId: "queues.get", target: queueRef };
  const first = client.read(fixtureContext(), call);
  await new Promise((resolve) => setImmediate(resolve));
  const second = client.read(fixtureContext(), call);
  await clock.drive(Promise.all([first, second]));
  assert.deepEqual(times, [0, 5000, 5000]);
});

void test("no more calls run at once than allowed, and all get their turn", async () => {
  const { http, client, clock } = setup({ concurrency: 2 });
  http.onSend = async () => {
    await new Promise<void>((resolve) => clock.after(10, resolve));
    return ok({});
  };
  const calls = Array.from({ length: 7 }, () =>
    client.read(fixtureContext(), { operationId: "queues.get", target: queueRef }),
  );
  const outcomes = await clock.drive(Promise.all(calls));
  assert.ok(outcomes.every(({ status }) => status === "ok"));
  assert.equal(http.mostAtOnce, 2);
});

void test("a call that is cancelled while it waits gives up its place", async () => {
  const { http, client, clock } = setup({ concurrency: 1 });
  http.onSend = async () => {
    await new Promise<void>((resolve) => clock.after(10, resolve));
    return ok({});
  };
  const call = { operationId: "queues.get", target: queueRef };
  const stop = new AbortController();
  const calls = [undefined, stop.signal, undefined].map((signal) =>
    client.read(fixtureContext(), call, signal),
  );
  await new Promise((resolve) => setImmediate(resolve));
  stop.abort();
  const outcomes = await clock.drive(Promise.all(calls));
  assert.deepEqual(outcomes.map(code), [null, "cancelled", null]);
  assert.equal(http.requests.length, 2);
});

void test("a silent provider cannot hold a call past its limits", async () => {
  for (const answer of ["hang", "hang-in-body"] as const) {
    const { http, read, clock } = setup();
    http.onSend = () => answer;
    const start = clock.now();
    const outcome = await read("queues.get", queueRef);
    assert.equal(code(outcome), "deadline_exceeded");
    assert.equal(clock.now() - start, 60_000);
    assert.equal(http.aborted, http.requests.length);
    assert.equal(clock.pending, 0);
  }
});

void test("cancelling or revoking stops a request that is under way", async () => {
  for (const [expected, act] of [
    [
      "cancelled",
      (stop: AbortController) => {
        stop.abort();
      },
    ],
    [
      "credential_unavailable",
      (_: AbortController, env: ReturnType<typeof setup>) => {
        env.broker.rotate();
      },
    ],
  ] as const) {
    const env = setup();
    const stop = new AbortController();
    env.http.onSend = () => {
      setImmediate(() => {
        act(stop, env);
      });
      return "hang";
    };
    const outcome = await env.read("queues.get", queueRef, {}, fixtureContext(), stop.signal);
    assert.equal(code(outcome), expected);
    assert.equal(env.http.aborted, 1);
  }
});

void test("a credential that ends between two pages keeps the first one back", async () => {
  const { http, broker, read } = setup();
  http.onSend = paged(30, true, 10);
  const acquire = broker.acquire.bind(broker);
  // The next signature is refused, and nothing else tells the transport about it.
  broker.acquire = async () => ({
    ...(await acquire()),
    sign: () =>
      http.requests.length === 0
        ? Promise.resolve({ authorization: "Bearer fixture" })
        : Promise.reject(new ConnectorError("credential_unavailable", "ended")),
  });
  const outcome = await read("queues.list", accountRef);
  assert.equal(code(outcome), "credential_unavailable");
  assert.equal(outcome.data, null);
  assert.equal(http.requests.length, 1);
});

void test("access that ends during a call keeps the answer back", async () => {
  const revoked = setup();
  revoked.http.onSend = () => {
    revoked.authorizer.rule = () => false;
    return ok({ private: "canary" });
  };
  const outcome = await revoked.read("queues.get", queueRef);
  assert.equal(code(outcome), "policy_denied");
  assert.ok(!JSON.stringify(outcome).includes("canary"));

  // Between two pages, even though the first one was already read.
  const paging = setup();
  const answer = paged(30, true, 10);
  paging.http.onSend = (request) => {
    paging.authorizer.rule = () => paging.http.requests.length < 1;
    return answer(request);
  };
  const list = await paging.read("queues.list", accountRef);
  assert.equal(code(list), "policy_denied");
  assert.equal(list.data, null);
  assert.equal(paging.http.requests.length, 1);
});

void test("a policy or grant that changes during a call ends it", async () => {
  for (const change of ["policyRevision", "grantRevision"] as const) {
    const { http, read, authorizer, directory } = setup();
    http.onSend = () => {
      authorizer[change] = "changed";
      if (change === "grantRevision") directory.revision = "changed";
      return ok({ private: "canary" });
    };
    const outcome = await read("queues.get", queueRef);
    assert.equal(code(outcome), "policy_denied");
    assert.equal(outcome.data, null);
  }
});

void test("a provider that denies a later page takes the whole list back", async () => {
  const { http, read } = setup();
  const answer = paged(30, true, 10);
  http.onSend = (request) => (http.requests.length === 2 ? refused(403) : answer(request));
  const outcome = await read("queues.list", accountRef);
  assert.equal(code(outcome), "forbidden");
  assert.equal(outcome.data, null);
});

void test("a long wait stops other calls before they send", async () => {
  const { http, read } = setup();
  http.answers.push(refused(429, { "retry-after": "50" }));
  await read("queues.get", queueRef);
  const other = await read("queues.get", queueRef);
  assert.equal(code(other), "rate_limited");
  assert.equal(other.error?.retryAfterMs, 50_000);
  assert.equal(http.requests.length, 1);
});

void test("a call that is cancelled during the provider's wait frees its place", async () => {
  const { http, client, clock, read } = setup({ concurrency: 1, attempts: 1 });
  http.answers.push(refused(429, { "retry-after": "5" }), ok({}));
  await read("queues.get", queueRef);
  const stop = new AbortController();
  const call = { operationId: "queues.get", target: queueRef };
  const waiting = client.read(fixtureContext(), call, stop.signal);
  await new Promise((resolve) => setImmediate(resolve));
  stop.abort();
  assert.equal(code(await waiting), "cancelled");
  assert.equal(clock.pending, 0);
  assert.equal((await read("queues.get", queueRef)).status, "ok");
});

void test("an unusable answer is malformed and never empty", async () => {
  const bad: [string, Answer][] = [
    ["queues.get", { body: "<html>" }],
    ["queues.get", { body: "[]" }],
    ["queues.get", { body: { result: {} } }],
    ["queues.get", { body: { success: "true", errors: [], result: {} } }],
    ["queues.get", { body: { success: true, errors: [] } }],
    ["queues.get", { chunks: [Uint8Array.from([0x7b, 0xff, 0x7d])] }],
    ["queues.list", ok({ queues: [] })],
    ["queues.list", ok(null)],
    ["r2.buckets.list", ok([])],
    ["r2.buckets.list", ok({ buckets: [] }, { cursor: 7 })],
  ];
  for (const [operation, answer] of bad) {
    const { http, read } = setup();
    http.answers.push(answer);
    const outcome = await read(operation, operation.endsWith("list") ? accountRef : queueRef);
    assert.equal(code(outcome), "malformed_response", JSON.stringify(answer));
  }
});

void test("a refusal inside a success status is a failure", async () => {
  const { http, read } = setup();
  http.answers.push({ body: { success: false, errors: [{ code: 7003, message: "x" }] } });
  const outcome = await read("queues.get", queueRef);
  assert.equal(code(outcome), "provider_rejected");
  assert.match(outcome.error?.reason ?? "", /7003/);
});

void test("data that comes with errors is partial", async () => {
  const { http, read } = setup();
  const body = { success: true, errors: [{ code: 1 }], result: { a: 1 } };
  http.answers.push({ body });
  const outcome = await read("queues.get", queueRef);
  assert.equal(outcome.status, "partial");
  assert.deepEqual(outcome.provenance.coverage.missing, ["provider errors"]);
});

void test("an incomplete page still leads to the items that did not fit", async () => {
  const { http, read, directory } = withUnclear();
  const build = fixtureRef({ kind: "worker_build", alias: "api" });
  directory.add("atlas", build, "build_uuid", "build-1");
  const lines = numbers(1, 60).map(({ id }) => [id, "x"]);
  http.onSend = () => ok({ lines, truncated: true });
  const seen: unknown[] = [];
  let cursor: string | undefined;
  for (const size of [25, 25, 10]) {
    const outcome = await read(
      "workers.builds.logs.list",
      build,
      cursor === undefined ? {} : { cursor },
    );
    assert.equal(outcome.status, "partial");
    assert.deepEqual(outcome.provenance.coverage.missing, ["provider errors"]);
    assert.equal((outcome.data as unknown[]).length, size);
    seen.push(...(outcome.data as unknown[]));
    cursor = outcome.nextCursor ?? undefined;
  }
  assert.equal(cursor, undefined);
  assert.deepEqual(seen, lines);

  // Errors on a page that is not the last one do not hide the next page.
  const more = setup();
  more.http.answers.push({
    body: {
      ...{ success: true, errors: [{ code: 1 }], result: numbers(1, 2) },
      result_info: { page: 1, per_page: 2, count: 2, total_count: 3 },
    },
  });
  const first = await more.read("queues.list", accountRef);
  assert.deepEqual(first.provenance.coverage.missing, ["provider errors"]);
  assert.notEqual(first.nextCursor, null);
});

void test("an answer over the size limit is cut off while it arrives", async () => {
  const { http, read } = setup({ responseBytes: 1000 });
  const chunk = Buffer.alloc(400, " ");
  http.answers.push({ chunks: [chunk, chunk, chunk, chunk] });
  assert.equal(code(await read("queues.get", queueRef)), "response_too_large");
});

void test("a list returns every item once, whatever the page sizes", async () => {
  for (const [total, limit, largest, info] of [
    [0, 25, 1000, true],
    [1, 25, 1000, true],
    [50, 25, 1000, true],
    [57, 25, 10, true],
    [57, 7, 3, true],
    [57, 25, 10, false],
  ] as const) {
    const { http, read } = setup();
    http.onSend = paged(total, info, largest);
    const seen: unknown[] = [];
    let cursor: string | null = null;
    let calls = 0;
    do {
      const outcome: Outcome<unknown> = await read("queues.list", accountRef, {
        limit,
        ...(cursor === null ? {} : { cursor }),
      });
      assert.equal(outcome.status, "ok");
      assert.ok(Array.isArray(outcome.data) && outcome.data.length <= limit);
      seen.push(...(outcome.data as unknown[]));
      cursor = outcome.nextCursor;
      assert.ok((calls += 1) < 30);
    } while (cursor !== null);
    assert.deepEqual(seen, numbers(1, total), `${total} by ${limit}`);
  }
});

void test("a cursor works only for the same list and grant", async () => {
  const { http, read, directory, authorizer } = setup();
  http.onSend = paged(60);
  const first = await read("queues.list", accountRef);
  const cursor = first.nextCursor ?? "";
  assert.ok(cursor !== "" && !cursor.includes("page"));
  const sent = http.requests.length;
  const attempts = [
    read("queues.list", accountRef, { cursor, limit: 10 }),
    read("kv.namespaces.list", accountRef, { cursor }),
    read("queues.list", accountRef, { cursor }, fixtureContext({ principalId: "agent:other" })),
  ];
  for (const outcome of await Promise.all(attempts)) assert.equal(code(outcome), "cursor_invalid");
  directory.revision = "grant-2";
  assert.equal(code(await read("queues.list", accountRef, { cursor })), "policy_denied");
  authorizer.rule = () => false;
  assert.equal(code(await read("queues.list", accountRef, { cursor })), "policy_denied");
  assert.equal(http.requests.length, sent);
});

void test("a token list follows the token and stops when the provider repeats itself", async () => {
  const { http, read } = setup();
  // A total saves the request that would only show an empty page.
  http.answers.push(ok(numbers(1, 3), { page: 1, total_count: 3 }));
  assert.equal((await read("queues.list", accountRef)).status, "ok");
  http.requests.length = 0;
  http.answers.push(
    ok({ buckets: numbers(1, 2) }, { cursor: "t2" }),
    ok({ buckets: numbers(3, 4) }, { cursor: "" }),
  );
  const all = await read("r2.buckets.list", accountRef);
  assert.deepEqual(all.data, numbers(1, 4));
  assert.equal(all.status, "ok");
  assert.match(http.requests[1]?.url ?? "", /cursor=t2/);

  http.answers.push(
    ok({ buckets: numbers(1, 2) }, { cursor: "t2" }),
    ok({ buckets: numbers(3, 4) }, { cursor: "t2" }),
  );
  const repeated = await read("r2.buckets.list", accountRef);
  assert.equal(repeated.status, "partial");
  assert.equal(repeated.nextCursor, null);
});

void test("a provider that goes round in circles is noticed, also across calls", async () => {
  for (const limit of [2, 50]) {
    const { http, read } = setup();
    // t1 leads to t2, t2 to t3, and t3 back to t1.
    http.onSend = ({ url }) => {
      const at = Number((new URL(url).searchParams.get("cursor") ?? "t0").slice(1));
      const items = numbers(at * 2 + 1, at * 2 + 2);
      return ok({ buckets: items }, { cursor: `t${String((at % 3) + 1)}` });
    };
    const seen: unknown[] = [];
    let cursor: string | undefined;
    let last;
    do {
      last = await read("r2.buckets.list", accountRef, { limit, ...(cursor && { cursor }) });
      seen.push(...(last.data as unknown[]));
      cursor = last.nextCursor ?? undefined;
    } while (cursor !== undefined && http.requests.length < 20);
    assert.equal(last.status, "partial");
    assert.equal(last.nextCursor, null);
    assert.deepEqual(seen, numbers(1, 8), "every page once");
  }
});

void test("a list without end stops", async () => {
  const { http, read } = setup({ requests: 2000 });
  http.onSend = () => {
    const at = http.requests.length;
    return ok({ buckets: numbers(at, at) }, { cursor: `t${String(at)}` });
  };
  let cursor: string | undefined;
  let outcome;
  do {
    outcome = await read("r2.buckets.list", accountRef, { limit: 100, ...(cursor && { cursor }) });
    cursor = outcome.nextCursor ?? undefined;
  } while (cursor !== undefined && http.requests.length < 1100);
  assert.equal(outcome.status, "partial");
  assert.equal(http.requests.length, 1000);
});

void test("a small limit asks for the smallest page and loses nothing", async () => {
  const { http, read } = setup();
  const all = numbers(1, 23);
  http.onSend = ({ url }) => {
    const query = new URL(url).searchParams;
    const [size, page] = [Number(query.get("per_page")), Number(query.get("page"))];
    if (size < 10) return refused(400);
    return ok(all.slice((page - 1) * size, page * size), { page, total_count: all.length });
  };
  for (const limit of [1, 3, 9, 10, 15]) {
    const seen: unknown[] = [];
    let cursor: string | undefined;
    do {
      const outcome = await read("d1.databases.list", accountRef, {
        ...{ limit },
        ...(cursor && { cursor }),
      });
      assert.equal(outcome.status, "ok");
      assert.ok((outcome.data as unknown[]).length <= limit);
      seen.push(...(outcome.data as unknown[]));
      cursor = outcome.nextCursor ?? undefined;
    } while (cursor !== undefined);
    assert.deepEqual(seen, all, `limit ${String(limit)}`);
  }
});

void test("a provider that ignores the page number is noticed, also across calls", async () => {
  const { http, read } = setup();
  http.onSend = () => ok(numbers(1, 5));
  const one = await read("queues.list", accountRef, { limit: 50 });
  assert.equal(one.status, "partial");
  assert.deepEqual(one.data, numbers(1, 5));
  const first = await read("queues.list", accountRef, { limit: 5 });
  assert.equal(first.status, "ok");
  const cursor = first.nextCursor ?? "";
  const second = await read("queues.list", accountRef, { limit: 5, cursor });
  assert.equal(second.status, "partial");
  assert.equal(second.nextCursor, null);
});

void test("a list that ends before its total is partial, unless it was filtered", async () => {
  const short =
    (total: number) =>
    ({ url }: { url: string }) =>
      ok(new URL(url).searchParams.get("page") === "1" ? numbers(1, 3) : [], {
        total_count: total,
      });
  const { http, read } = setup();
  http.onSend = short(9);
  const outcome = await read("queues.list", accountRef);
  assert.equal(outcome.status, "partial");
  assert.deepEqual(outcome.provenance.coverage, {
    ...{ complete: false, items: 3, pages: 2, missing: ["items the provider counted"] },
  });
  const filtered = await read("d1.databases.list", accountRef, { params: { name: "a" } });
  assert.equal(filtered.status, "ok");
});

void test("what was read before a failure is kept and can be continued", async () => {
  const { http, read } = setup({ attempts: 1 });
  const answer = paged(30, true, 10);
  http.onSend = (request) => (http.requests.length === 2 ? refused(500) : answer(request));
  const first = await read("queues.list", accountRef);
  assert.equal(first.status, "partial");
  assert.deepEqual(first.data, numbers(1, 10));
  assert.match(first.error.reason, /provider_unavailable/);
  const rest = await read("queues.list", accountRef, { cursor: first.nextCursor ?? "" });
  assert.deepEqual(rest.data, numbers(11, 30));
});

void test("a call has a budget of requests", async () => {
  const { http, read } = setup({ requests: 4 });
  http.onSend = paged(1000, true, 2);
  const outcome = await read("queues.list", accountRef, { limit: 100 });
  assert.equal(outcome.status, "partial");
  assert.equal(http.requests.length, 4);
  assert.notEqual(outcome.nextCursor, null);
});

void test("the fixed D1 query is sent as it is", async () => {
  const { http, read, directory } = setup();
  const target = fixtureRef({ kind: "d1_database", alias: "sessions" });
  directory.add("atlas", target, "database_id", "db-1");
  http.answers.push(ok([{ results: [] }]));
  assert.equal((await read("d1.schema.inspect", target)).status, "ok");
  assert.match(String(http.requests[0]?.body), /^\{"sql":"SELECT m\.name/);
  const other = await read("d1.schema.inspect", target, { params: { sql: "SELECT 1" } });
  assert.equal(code(other), "invalid_request");
  assert.equal(http.requests.length, 1);
});

/** As if somebody had checked the permissions that the provider's sources disagree about. */
const withUnclear = () =>
  setup(
    {},
    createManifest(
      SELECTIONS.map((one) => ({ ...one, disabled: null })),
      UPSTREAM,
      { extra: S3_OPERATIONS },
    ),
  );
const workerRef = fixtureRef({ kind: "worker", alias: "api" });

void test("a telemetry query cannot leave its Worker and stores nothing", async () => {
  const { http, read, directory } = withUnclear();
  directory.add("atlas", workerRef, "script_name", "api-dev");
  const query = async (params: Record<string, unknown>) => {
    http.answers.push(ok({ events: [] }));
    const outcome = await read("telemetry.events.query", workerRef, { params });
    if (code(outcome) !== null) http.answers.length = 0;
    return code(outcome);
  };
  const base = { queryId: "q", timeframe: { from: 1, to: 2 } };
  const own = [
    ["dataset", "cloudflare-workers"],
    ["$metadata.service", "api-dev"],
  ].map(([key, value]) => ({ kind: "filter", key, operation: "eq", type: "string", value }));
  const sent = () => JSON.parse(String(http.requests.at(-1)?.body)) as unknown;

  assert.equal(await query(base), null);
  assert.deepEqual(sent(), {
    ...{ ...base, view: "events", dry: true },
    parameters: { filterCombination: "and", filters: own },
  });
  const theirs = [{ key: "$metadata.service", operation: "eq", type: "string", value: "other" }];
  const parameters = { filterCombination: "or", filters: theirs, needle: { value: "x" } };
  const more = { offset: "e1", offsetDirection: "next", limit: 5, view: "invocations" };
  assert.equal(await query({ ...base, ...more, parameters }), null);
  assert.deepEqual(sent(), {
    ...{ ...base, ...more, dry: true },
    parameters: {
      ...{ needle: { value: "x" }, filterCombination: "and" },
      filters: [...own, { kind: "group", filterCombination: "or", filters: theirs }],
    },
  });
  const count = http.requests.length;
  for (const bad of [
    ...[{ dry: false }, { view: "traces" }, { view: 1 }, { parameters: "x" }, { chart: true }],
    ...[{ parameters: { datasets: ["x"] } }, { parameters: { filters: {} } }],
    { parameters: { filterCombination: "xor" } },
  ]) {
    assert.equal(await query({ ...base, ...bad }), "invalid_request", JSON.stringify(bad));
  }
  assert.equal(code(await read("telemetry.events.query", accountRef)), "invalid_request");
  assert.equal(http.requests.length, count);
  // The operation itself stays off.
  const off = setup();
  assert.equal(
    code(await off.read("telemetry.events.query", workerRef, { params: base })),
    "operation_disabled",
  );
});

void test("a long build log is read once and not again for each hundred lines", async () => {
  const { http, read, directory } = withUnclear();
  const build = fixtureRef({ kind: "worker_build", alias: "api" });
  directory.add("atlas", build, "build_uuid", "build-1");
  const lines = Array.from({ length: 6000 }, (_, i) => [i, `line ${i}`]);
  http.answers.push(
    ok({ lines: lines.slice(0, 5000), cursor: "c1", truncated: false }),
    ok({ lines: lines.slice(5000), truncated: false }),
  );
  const log = await read("workers.builds.logs.list", build, { limit: 10_000 });
  assert.equal(log.status, "ok");
  assert.deepEqual(log.data, lines);
  assert.equal(log.nextCursor, null);
  assert.equal(http.requests.length, 2);
  for (const [id, target, limit] of [
    ["workers.builds.logs.list", build, 10_001],
    ["queues.list", accountRef, 101],
  ] as const) {
    assert.equal(code(await read(id, target, { limit })), "invalid_request");
  }
  assert.equal(http.requests.length, 2);
});

void test("a build log that the provider cut is not complete", async () => {
  const { http, read, directory } = withUnclear();
  const build = fixtureRef({ kind: "worker_build", alias: "api" });
  directory.add("atlas", build, "build_uuid", "build-1");
  const log = (result: object) => ok({ lines: [[1, "a"]], ...result });
  http.answers.push(log({ truncated: true }));
  const cut = await read("workers.builds.logs.list", build);
  assert.deepEqual([cut.status, code(cut)], ["partial", "incomplete"]);
  assert.match(cut.error?.reason ?? "", /cut the list/);
  http.answers.push(log({ truncated: false }));
  assert.equal((await read("workers.builds.logs.list", build)).status, "ok");
});

void test("usage is read with a filter in the body and builds and checks by their ID", async () => {
  const { http, read, directory } = withUnclear();
  const build = fixtureRef({ kind: "worker_build", alias: "api" });
  const check = fixtureRef({ kind: "health_check", alias: "home", scopeAlias: "main" });
  directory
    .add("atlas", build, "build_uuid", "build-1")
    .add("atlas", check, "healthcheck_id", "check-1");
  http.answers.push(ok({}), ok({ status: "stopped" }), ok({ status: "healthy" }));
  const params = { Metric: "usage", Granularity: "DAILY", GroupBy: [] };
  assert.equal((await read("billing.usage.query", accountRef, { params })).status, "ok");
  assert.equal((await read("workers.builds.get", build)).status, "ok");
  assert.equal((await read("health_checks.get", check)).status, "ok");
  const [usage, ...others] = http.requests;
  assert.equal(usage?.method, "POST");
  assert.match(usage.url, /\/accounts\/[0-9a-f]{32}\/billable\/usage$/);
  assert.deepEqual(JSON.parse(String(usage.body)), params);
  assert.deepEqual(
    others.map(({ method, url, body }) => [method, url.split("/").slice(-2).join("/"), body]),
    [
      ["GET", "builds/build-1", null],
      ["GET", "healthchecks/check-1", null],
    ],
  );
  const more = { params: { ...params, Threshold: 1 } };
  assert.equal(code(await read("billing.usage.query", accountRef, more)), "invalid_request");
});

// GraphQL

const metrics = (document: string): ManifestEntry => ({
  descriptor: {
    ...{ id: "metrics.queue", version: 1, transport: "graphql", method: "POST" },
    ...{ path: "queue_backlog", scope: "account", targetKind: "queue", risk: "READ" },
    ...{ dataClass: "metadata", pagination: { mode: "single", maxPageSize: null } },
    ...{ permissionCandidates: ["Account Analytics Read"], entitlement: null },
    ...{ sourceRevision: "d".repeat(40), disabledReason: null },
  },
  query: {
    ...{ type: "object", additionalProperties: false, required: ["since"] },
    properties: { since: { type: "string" }, queueId: { type: "string" } },
  },
  ...{ paging: null, itemsAt: "", body: null, document },
});
const graphql = (document: string) =>
  setup({}, createManifest(SELECTIONS, UPSTREAM, { extra: [...S3_OPERATIONS, metrics(document)] }));

void test("a GraphQL query gets its IDs from the grant and never from the caller", async () => {
  const document = "query ($accountTag: string, $queueId: string, $since: Time) { viewer }";
  const { http, read } = graphql(document);
  http.answers.push({ body: { data: { viewer: 1 }, errors: null } });
  const params = { since: "2026-01-01T00:00:00Z" };
  assert.equal((await read("metrics.queue", queueRef, { params })).status, "ok");
  const [request] = http.requests;
  assert.equal(request?.url, "https://api.cloudflare.com/client/v4/graphql");
  assert.deepEqual(JSON.parse(String(request.body)), {
    query: document,
    variables: { ...params, accountTag: ACCOUNT_ID, queueId: "queue-1" },
  });
  const forged = await read("metrics.queue", queueRef, { params: { ...params, queueId: "x" } });
  assert.equal(code(forged), "invalid_request");
  const open = graphql("query ($since: Time) { viewer }");
  assert.equal(code(await open.read("metrics.queue", queueRef, { params })), "invalid_request");
  assert.equal(open.http.requests.length, 0);
});

void test("GraphQL errors make an answer partial, denied or failed", async () => {
  const { http, read } = graphql("query ($queueId: string) { viewer }");
  const params = { since: "x" };
  const errors = (extension?: string) => [{ message: "m", extensions: { code: extension } }];
  for (const [body, expected] of [
    [{ data: { viewer: 1 }, errors: errors() }, "incomplete"],
    [{ data: null, errors: errors("authz") }, "forbidden"],
    [{ data: null, errors: errors("other") }, "provider_rejected"],
    [{ data: null }, "malformed_response"],
    [{ data: null, errors: "x" }, "malformed_response"],
    [{ data: 1 }, "malformed_response"],
    [{ data: { viewer: 1 }, errors: ["not an error object"] }, "malformed_response"],
  ] as const) {
    http.answers.push({ body });
    assert.equal(code(await read("metrics.queue", queueRef, { params })), expected);
  }
  // The query budget is a limit like any other: it is waited for, and then tried again.
  const before = http.requests.length;
  http.answers.push(
    { body: { data: null, errors: errors("budget") } },
    { body: { data: { viewer: 1 } } },
  );
  assert.equal((await read("metrics.queue", queueRef, { params })).status, "ok");
  assert.equal(http.requests.length, before + 2);
  for (let i = 0; i < 3; i += 1) {
    http.answers.push({ body: { data: null, errors: errors("budget") } });
  }
  assert.equal(code(await read("metrics.queue", queueRef, { params })), "rate_limited");
});

// S3

const s3 = (inner: string, truncated = "false") =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
  `<Name>captures-dev</Name><IsTruncated>${truncated}</IsTruncated>${inner}</ListBucketResult>`;
const object = (key: string, size = "3") =>
  `<Contents><Key>${key}</Key><Size>${size}</Size><ETag>&quot;e&quot;</ETag></Contents>`;

void test("an S3 list needs a prefix and follows its token", async () => {
  const { http, read } = setup();
  http.answers.push(
    {
      body: s3(
        `${object("works/a b&amp;c.png")}<NextContinuationToken>t/2=</NextContinuationToken>`,
        "true",
      ),
    },
    { body: s3(object("works/a b/&#x263A;")) },
  );
  const outcome = await read("r2.objects.list", bucketRef, { params: { prefix: "works/a b" } });
  assert.deepEqual(outcome.data, [
    { key: "works/a b&c.png", size: 3, etag: '"e"', lastModified: null },
    { key: "works/a b/☺", size: 3, etag: '"e"', lastModified: null },
  ]);
  const base = `https://${ACCOUNT_ID}.r2.cloudflarestorage.com/captures-dev?prefix=works%2Fa%20b&max-keys=25`;
  assert.deepEqual(
    http.requests.map(({ url }) => url),
    [`${base}&list-type=2`, `${base}&continuation-token=t%2F2%3D&list-type=2`],
  );
  assert.equal(code(await read("r2.objects.list", bucketRef)), "invalid_request");
});

void test("unusable or hostile S3 lists are refused", async () => {
  const doctype = '<!DOCTYPE x [<!ENTITY a "b">]>';
  for (const body of [
    "",
    "text",
    "<Error><Code>x</Code></Error>",
    s3("").replace("</ListBucketResult>", ""),
    s3("<Contents><Key>a</Contents></Key>"),
    s3(object("a", "-1")),
    s3("", "maybe"),
    s3("", "true"),
    s3("<NextContinuationToken>t</NextContinuationToken>"),
    doctype + s3(object("&a;")),
    s3(object("&a;")),
    s3(object("&#x110000;")),
    s3("<![CDATA[x]]>"),
    s3("<?xml version='1.0'?>"),
    s3("") + s3(""),
    "<a>".repeat(5000),
  ]) {
    const { http, read } = setup();
    http.answers.push({ body });
    const outcome = await read("r2.objects.list", bucketRef, { params: { prefix: "a" } });
    assert.equal(code(outcome), "malformed_response", body.slice(0, 200));
  }
});

void test("an object is described from its headers, and its key cannot leave the bucket", async () => {
  const { http, read } = setup();
  http.answers.push({ headers: { "content-length": "12", etag: '"e"' }, body: "" });
  const params = { object_key: "works/a b+c/ü?.png" };
  const outcome = await read("r2.objects.head", bucketRef, { params });
  assert.deepEqual(outcome.data, { size: 12, etag: '"e"', lastModified: null, contentType: null });
  assert.equal(http.requests[0]?.method, "HEAD");
  assert.match(http.requests[0].url, /\/captures-dev\/works\/a%20b%2Bc\/%C3%BC%3F\.png$/);
  for (const key of ["../other/x", "a/../../x", "/x", "a//b", ".", "a/"]) {
    const refusedKey = await read("r2.objects.head", bucketRef, { params: { object_key: key } });
    assert.equal(code(refusedKey), "invalid_request", key);
  }
  assert.equal(http.requests.length, 1);
});

void test("an ID that could change the address is refused", async () => {
  for (const id of ["a/b", "..", "a?b", "a%2fb", "a#b", "", "a b", "é", "a\n"]) {
    const { http, read, directory } = setup();
    const target = fixtureRef({ kind: "queue", alias: "bad" });
    directory.add("atlas", target, "queue_id", id);
    assert.equal(code(await read("queues.get", target)), "invalid_request", id);
    assert.equal(http.requests.length, 0);
  }
});

void test("requests of every kind of read match the pinned baseline", async (t) => {
  const answered =
    (answers: Answer[], prepare: (w: ReturnType<typeof setup>) => unknown = () => null) =>
    async () => {
      const w = setup();
      w.http.answers.push(...answers);
      prepare(w);
      const outcome = await w.read("queues.get", queueRef);
      return {
        status: code(outcome) ?? outcome.status,
        requests: w.http.requests.length,
        changes: 0,
      };
    };
  await matchBaseline(t, new URL("baseline.json", import.meta.url), {
    single: answered([ok({})]),
    pages: async () => {
      const w = setup();
      w.http.onSend = paged(30, true, 10);
      const outcome = await w.read("queues.list", accountRef);
      return { status: outcome.status, requests: w.http.requests.length, changes: 0 };
    },
    busyThenOk: answered([refused(429, { "retry-after": "1" }), ok({})]),
    alwaysFailing: answered([refused(500), refused(500), refused(500), refused(500)]),
    notFound: answered([refused(404)]),
    denied: answered([], (w) => (w.authorizer.rule = () => false)),
    withoutCredential: answered([], (w) => (w.broker.available = false)),
  });
});

void test("resuming inside a provider page rejects changed contents instead of applying an old offset", async () => {
  const { http, read } = setup();
  http.answers.push(ok(numbers(1, 3), { total_count: 3 }), ok(numbers(2, 4), { total_count: 4 }));
  const first = await read("queues.list", accountRef, { limit: 1 });
  assert.deepEqual(first.data, numbers(1, 1));
  assert.ok(first.nextCursor);
  const resumed = await read("queues.list", accountRef, { limit: 1, cursor: first.nextCursor });
  assert.equal(code(resumed), "cursor_invalid");
  assert.equal(resumed.data, null);
  assert.equal(http.requests.length, 2);
});

void test("response metadata is case insensitive, rejects duplicate names and never returns header values on error", async () => {
  const { http, read } = setup();
  http.answers.push(
    { body: { success: true, errors: [], result: {} }, headers: { "CF-Ray": "fixture-ray-2" } },
    {
      body: { success: true, errors: [], result: {} },
      headers: { "CF-Ray": "fixture-ray-2", "cf-ray": "fixture-private-sentinel" },
    },
  );
  assert.equal((await read("queues.get", queueRef)).provenance.providerRequestId, "fixture-ray-2");
  const denied = await read("queues.get", queueRef);
  assert.equal(code(denied), "malformed_response");
  assert.doesNotMatch(JSON.stringify(denied), /fixture-private-sentinel/);
  http.answers.push({
    body: { success: true, errors: [], result: {} },
    headers: { "cf-ray": "fixture-private-sentinel" },
  });
  const clean = await read("queues.get", queueRef);
  assert.equal(clean.provenance.providerRequestId, null);
  assert.doesNotMatch(JSON.stringify(clean), /fixture-private-sentinel/);
});

void test("S3 list rejects a mismatched bucket or an object outside the requested prefix", async () => {
  for (const body of [
    s3(object("works/ok.png")).replace("captures-dev", "unrelated-fixture"),
    s3("<Prefix>other/</Prefix>" + object("works/ok.png")),
    s3(object("private/other.png")),
    s3(object("works/invalid&#0;.png")),
    s3(object("works/&constructor;.png")),
    s3("<IsTruncated>false</IsTruncated>" + object("works/ok.png")),
  ]) {
    const { http, read } = setup();
    http.answers.push({ body });
    const got = await read("r2.objects.list", bucketRef, { params: { prefix: "works/" } });
    assert.equal(code(got), "malformed_response");
    assert.equal(got.data, null);
    assert.doesNotMatch(JSON.stringify(got), /other.png|unrelated-fixture/);
  }
});

void test("S3 metadata returned without echoed scope still uses the requested object prefix", async () => {
  const { http, read } = setup();
  http.answers.push({ body: s3(object("works/ok.png")).replace("<Name>captures-dev</Name>", "") });
  const got = await read("r2.objects.list", bucketRef, { params: { prefix: "works/" } });
  assert.equal(got.status, "ok");
  assert.deepEqual(got.data, [{ key: "works/ok.png", size: 3, etag: '"e"', lastModified: null }]);
});
