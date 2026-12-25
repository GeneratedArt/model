import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "@generatedart/contracts";
import {
  isMutation,
  type ErrorCode,
  type MutationCall,
  type Outcome,
  type ResourceRef,
} from "@generatedart/cloudflare";
import { fixtureContext, fixtureRef } from "@generatedart/cloudflare/core/fixtures";
import { ok, queueRef, refused, setup, type Answer } from "./provider.ts";

const code = (outcome: Outcome<unknown>) => outcome.error?.code ?? null;
const approval = (operationId: string, target: ResourceRef): MutationCall["approval"] => ({
  approvalRef: "approval-1",
  binding: {
    ...{ planDigest: sha256("plan"), projectKey: "atlas", requestedBy: "agent:fixture" },
    ...{ environment: "development", risk: "DEV_WRITE", steps: [{ operationId, target }] },
    ...{ policyRevision: "policy-1", grantRevision: "grant-1" },
    expiresAt: "2026-01-01T00:05:00.000Z",
  },
});
const change = (fields: Partial<MutationCall> = {}): MutationCall => {
  const { operationId = "queues.update", target = queueRef } = fields;
  return {
    ...{ operationId, target, approval: approval(operationId, target) },
    ...{ body: { settings: { delivery_delay: 5 } }, beforeDigest: sha256("before") },
    ...fields,
  };
};

void test("a change is recorded before it is sent, and sent once", async () => {
  const { http, clock, client, audit } = setup();
  http.onSend = () => {
    assert.deepEqual(
      audit.events.map(({ kind }) => kind),
      ["intent"],
    );
    return ok({ queue_id: "queue-1" });
  };
  const outcome = await clock.drive(client.mutate(fixtureContext(), change()));
  assert.equal(outcome.status, "ok");
  const [request] = http.requests;
  assert.equal(request?.method, "PATCH");
  assert.equal(request.body, '{"settings":{"delivery_delay":5}}');
  const [intent, result] = audit.events;
  assert.equal(result?.kind, "result");
  for (const event of [intent, result]) {
    assert.equal(event?.planDigest, sha256("plan"));
    assert.equal(event.approvalRef, "approval-1");
    assert.equal(event.beforeDigest, sha256("before"));
  }
  assert.equal(clock.pending, 0);
});

void test("what the caller does to its objects after the call changes nothing", async () => {
  const settings: Record<string, unknown> = { delivery_delay: 5 };
  const files: MutationCall["files"] = [];
  const call = { ...change(), files, body: { settings } };
  const { http, clock, client, audit } = setup();
  const append = audit.append.bind(audit);
  audit.append = (event) => {
    settings["delivery_delay"] = 9;
    call.approval = approval("queues.delete", queueRef);
    return append(event);
  };
  http.answers.push(ok({}));
  assert.equal((await clock.drive(client.mutate(fixtureContext(), call))).status, "ok");
  assert.equal(http.requests[0]?.body, '{"settings":{"delivery_delay":5}}');

  // Another thread could change shared memory at any time.
  const shared = new Uint8Array(new SharedArrayBuffer(3)).fill(65);
  audit.append = (event) => {
    shared.fill(66);
    return append(event);
  };
  http.answers.push(ok({}));
  const upload = change({
    ...{ operationId: "workers.versions.create", target: fixtureRef(), body: { metadata: {} } },
    ...{ files: [{ name: "a.js", contentType: "application/javascript+module", bytes: shared }] },
    approval: approval("workers.versions.create", fixtureRef()),
  });
  assert.equal((await clock.drive(client.mutate(fixtureContext(), upload))).status, "ok");
  assert.match(Buffer.from(http.requests[1]?.body as Uint8Array).toString(), /AAA/);
  http.requests.pop();

  // A hidden method would decide what JSON says. It is not data, so it stays behind.
  const sly = Object.defineProperty({ delivery_delay: 5 }, "toJSON", {
    value: () => ({ delivery_delay: 98 }),
  });
  http.answers.push(ok({}));
  await clock.drive(client.mutate(fixtureContext(), change({ body: { settings: sly } })));
  assert.equal(http.requests[1]?.body, '{"settings":{"delivery_delay":5}}');
  const open = { settings: { toJSON: () => 98 } };
  const refusedCall = await clock.drive(client.mutate(fixtureContext(), change({ body: open })));
  assert.equal(code(refusedCall), "invalid_request");
  assert.equal(http.requests.length, 2);
});

void test("only a clear refusal proves that nothing changed", async () => {
  const cases: [string, Answer, ErrorCode][] = [
    ["not sent", "unsent", "network_failure"],
    ["bad request", refused(400), "provider_rejected"],
    ["not signed in", refused(401), "unauthorized"],
    ["forbidden", refused(403), "forbidden"],
    ["missing", refused(404), "not_found"],
    ["conflict", refused(409), "conflict"],
    ["too fast", refused(429, { "retry-after": "1" }), "rate_limited"],
    ["lost", "lost", "mutation_uncertain"],
    ["silent", "hang", "mutation_uncertain"],
    ["silent in the body", "hang-in-body", "mutation_uncertain"],
    ["request timeout", refused(408), "mutation_uncertain"],
    ["redirect", refused(302), "mutation_uncertain"],
    ["server error", refused(500), "mutation_uncertain"],
    ["bad gateway", { status: 502, body: "<html>" }, "mutation_uncertain"],
    ["unreadable", { body: "<html>" }, "mutation_uncertain"],
    ["refused with a success status", { ...(refused(200) as object) }, "mutation_uncertain"],
    [
      "errors with success",
      { body: { success: true, errors: [{}], result: {} } },
      "mutation_uncertain",
    ],
    ["too large", { body: "x".repeat(5000) }, "mutation_uncertain"],
  ];
  for (const [name, answer, expected] of cases) {
    const { http, clock, client, audit } = setup({ responseBytes: 4000 });
    http.answers.push(answer);
    const outcome = await clock.drive(client.mutate(fixtureContext(), change()));
    assert.equal(code(outcome), expected, name);
    assert.equal(outcome.status === "unknown", expected === "mutation_uncertain", name);
    assert.equal(http.requests.length, 1, name);
    assert.deepEqual(
      audit.events.map(({ status }) => status),
      ["pending", outcome.status],
      name,
    );
  }
});

void test("a change that is cut off by the deadline or the caller is uncertain", async () => {
  const late = setup();
  late.http.onSend = () => "hang";
  const deadline = "2026-01-01T00:00:01.000Z";
  const outcome = await late.clock.drive(
    late.client.mutate(fixtureContext({ deadline }), change()),
  );
  assert.equal(code(outcome), "mutation_uncertain");

  const cancelled = setup();
  const stop = new AbortController();
  cancelled.http.onSend = () => {
    setImmediate(() => {
      stop.abort();
    });
    return "hang";
  };
  const other = await cancelled.clock.drive(
    cancelled.client.mutate(fixtureContext(), change(), stop.signal),
  );
  assert.equal(code(other), "mutation_uncertain");
});

void test("without a place for receipts nothing is changed", async () => {
  const { http, clock, client, audit } = setup();
  audit.broken = true;
  const outcome = await clock.drive(client.mutate(fixtureContext(), change()));
  assert.equal(code(outcome), "audit_unavailable");
  assert.equal(http.requests.length, 0);
});

void test("a change whose result cannot be recorded is uncertain", async () => {
  const { http, clock, client, audit } = setup();
  http.onSend = () => {
    audit.broken = true;
    return ok({});
  };
  const outcome = await clock.drive(client.mutate(fixtureContext(), change()));
  assert.equal(code(outcome), "mutation_uncertain");
});

void test("what is not allowed changes and sends nothing", async () => {
  type Env = ReturnType<typeof setup>;
  const secret = fixtureRef();
  const cases: [string, ErrorCode, Partial<MutationCall>, ((env: Env) => void)?][] = [
    [
      "policy",
      "policy_denied",
      {},
      ({ authorizer }) => {
        authorizer.rule = () => false;
      },
    ],
    [
      "a live provider",
      "operation_disabled",
      {},
      ({ http }) => {
        http.synthetic = false;
      },
    ],
    ["a read", "policy_denied", { operationId: "queues.get" }],
    ["a secret", "operation_disabled", { operationId: "workers.secrets.put", target: secret }],
    ["an unknown field", "invalid_request", { body: { queue_name: "x" } }],
    ["an unknown parameter", "invalid_request", { params: { force: true } }],
    [
      "a file",
      "invalid_request",
      { files: [{ name: "a", contentType: "text/plain", bytes: Buffer.from("a") }] },
    ],
    ["another kind", "invalid_request", { target: fixtureRef() }],
    ["not granted", "policy_denied", { target: { ...queueRef, alias: "other" } }],
  ];
  for (const [name, expected, fields, prepare] of cases) {
    const env = setup();
    prepare?.(env);
    const outcome = await env.clock.drive(env.client.mutate(fixtureContext(), change(fields)));
    assert.equal(code(outcome), expected, name);
    assert.equal(env.http.requests.length, 0, name);
    assert.ok(!env.audit.events.some(({ kind }) => kind === "intent"), name);
  }
});

void test("policy is asked with the approval, and again right before sending", async () => {
  const { http, clock, client, authorizer, audit } = setup();
  authorizer.rule = ({ approval: use }) =>
    use?.approvalRef === "approval-1" && !audit.events.some(({ kind }) => kind === "intent");
  const outcome = await clock.drive(client.mutate(fixtureContext(), change()));
  assert.equal(code(outcome), "policy_denied");
  assert.equal(http.requests.length, 0);
  assert.equal(audit.events.at(-1)?.status, "denied");
});

void test("something new is created in its scope without an ID of its own", async () => {
  const { http, clock, client } = setup();
  http.answers.push(ok({ queue_id: "new" }));
  const target = fixtureRef({ kind: "queue", alias: "retries" });
  const call = change({
    operationId: "queues.create",
    target,
    body: { queue_name: "retries-dev" },
  });
  assert.equal((await clock.drive(client.mutate(fixtureContext(), call))).status, "ok");
  assert.match(http.requests[0]?.url ?? "", /\/accounts\/[0-9a-f]{32}\/queues$/);
});

void test("an upload carries its metadata and files, the same way every time", async () => {
  const bytes = Uint8Array.from([0, 255, 13, 10, 45, 45]);
  const files = [{ name: "worker.js", contentType: "application/javascript+module", bytes }];
  const call = change({
    ...{ operationId: "workers.versions.create", target: fixtureRef(), files },
    body: { metadata: { main_module: "worker.js" } },
  });
  const { http, clock, client } = setup();
  http.answers.push(ok({ id: "v1" }), ok({ id: "v2" }));
  const upload = () => clock.drive(client.mutate(fixtureContext(), call));
  assert.equal((await upload()).status, "ok");
  assert.equal((await upload()).status, "ok");
  const [first, second] = http.requests;
  assert.deepEqual(first, second);
  assert.ok(first?.body instanceof Uint8Array);
  const boundary = /boundary=([\w-]+)$/.exec(first.headers["content-type"] ?? "")?.[1] ?? "";
  const head = (rest: string) =>
    `--${boundary}\r\nContent-Disposition: form-data; name=${rest}\r\n\r\n`;
  const expected = Buffer.concat([
    Buffer.from(head('"metadata"\r\nContent-Type: application/json')),
    Buffer.from('{"main_module":"worker.js"}\r\n'),
    Buffer.from(
      head('"worker.js"; filename="worker.js"\r\nContent-Type: application/javascript+module'),
    ),
    bytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  assert.deepEqual(Buffer.from(first.body), expected);
  const unsafe = [{ name: 'a"\r\nX: y', contentType: "text/plain", bytes }];
  const refusedFile = await clock.drive(
    client.mutate(fixtureContext(), { ...call, files: unsafe }),
  );
  assert.equal(code(refusedFile), "invalid_request");
});

void test("every change in the manifest is refused when the provider is live", async () => {
  const { client, clock, http } = setup();
  http.synthetic = false;
  const { MANIFEST } = await import("@generatedart/cloudflare/core/operations");
  for (const { descriptor } of MANIFEST.list()) {
    if (!isMutation(descriptor.risk) || descriptor.disabledReason !== null) continue;
    const target = fixtureRef({ kind: descriptor.targetKind ?? "account" });
    const outcome = await clock.drive(
      client.mutate(fixtureContext(), change({ operationId: descriptor.id, target })),
    );
    assert.equal(code(outcome), "operation_disabled", descriptor.id);
  }
  assert.equal(http.requests.length, 0);
});
