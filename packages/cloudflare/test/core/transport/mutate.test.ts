import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "@generatedart/contracts";
import {
  ConnectorError,
  isMutation,
  requestDigest,
  requireProposed,
  type ErrorCode,
  type JsonObject,
  type MutationCall,
  type Outcome,
  type ProposedCall,
} from "@generatedart/cloudflare";
import { fixtureContext, fixtureRef } from "@generatedart/cloudflare/core/fixtures";
import { requireSignable } from "@generatedart/cloudflare/core/transport";
import { ok, queueRef, refused, setup, type Answer } from "./provider.ts";

const code = (outcome: Outcome<unknown>) => outcome.error?.code ?? null;
const stepOf = (proposed: ProposedCall) => ({
  ...{ operationId: proposed.operationId, target: proposed.target },
  requestDigest: requestDigest(proposed),
});
const approval = (proposed: ProposedCall): MutationCall["approval"] => ({
  approvalRef: "approval-1",
  binding: {
    ...{ planDigest: sha256("plan"), projectKey: "atlas", requestedBy: "agent:fixture" },
    ...{ environment: "development", risk: "DEV_WRITE", steps: [stepOf(proposed)] },
    ...{ policyRevision: "policy-1", grantRevision: "grant-1" },
    expiresAt: "2026-01-01T00:05:00.000Z",
  },
});
/** A call that somebody approved exactly like this, or as `proposed` with its placeholders. */
const change = (
  fields: Partial<MutationCall> = {},
  { body: placeholders, ...rest }: Partial<ProposedCall> = {},
): MutationCall => {
  const { operationId = "queues.update", target = queueRef, params = {}, files = [] } = fields;
  const { body = { settings: { delivery_delay: 5 } } } = fields;
  const proposed: ProposedCall = {
    ...{ operationId, target, params: params as JsonObject },
    body: placeholders ?? (body as JsonObject),
    files: files.map(({ name, contentType, bytes }) => ({
      ...{ name, contentType, digest: sha256(bytes) },
    })),
    ...rest,
  };
  return {
    ...{ operationId, target, params, body, files, proposed, approval: approval(proposed) },
    beforeDigest: sha256("before"),
    ...fields,
  };
};

void test("a change is recorded before it is sent, and sent once", async () => {
  const { http, clock, client, audit, manifest } = setup();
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
    assert.deepEqual(
      [event.policyRevision, event.grantRevision, event.evidenceClass],
      ["policy-1", "grant-1", "synthetic"],
    );
  }
  assert.equal(outcome.provenance.manifestDigest, manifest.digest);
  assert.equal(outcome.provenance.evidenceClass, "synthetic");
  assert.equal(clock.pending, 0);
});

void test("what the caller does to its objects after the call changes nothing", async () => {
  const settings: Record<string, unknown> = { delivery_delay: 5 };
  const files: MutationCall["files"] = [];
  const call = { ...change({ body: { settings } }), files };
  const { http, clock, client, audit } = setup();
  const append = audit.append.bind(audit);
  audit.append = (event) => {
    settings["delivery_delay"] = 9;
    // Everything that belongs together is changed together.
    Object.assign(call, change({ body: { settings: { delivery_delay: 9 } } }));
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
  const refusedCall = await clock.drive(
    client.mutate(fixtureContext(), { ...change(), body: open }),
  );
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

void test("a change that is cut off by the deadline is uncertain", async () => {
  const late = setup();
  late.http.onSend = () => "hang";
  const deadline = "2026-01-01T00:00:01.000Z";
  const outcome = await late.clock.drive(
    late.client.mutate(fixtureContext({ deadline }), change()),
  );
  assert.equal(code(outcome), "mutation_uncertain");
});

void test("the caller can stop a change until it is signed, and not after", async () => {
  for (const when of ["before", "record", "policy", "signing", "sent"] as const) {
    const env = setup();
    const stop = new AbortController();
    const stopNow = () => {
      stop.abort();
    };
    let signed = 0;
    env.broker.onSign = () => {
      signed += 1;
      if (when === "signing") stopNow();
    };
    const append = env.audit.append.bind(env.audit);
    env.audit.append = (event) => {
      if (when === "record" && event.kind === "intent") stopNow();
      return append(event);
    };
    let asked = 0;
    const { rule } = env.authorizer;
    env.authorizer.rule = (request) => {
      if ((asked += 1) === 2 && when === "policy") stopNow();
      return rule(request);
    };
    env.http.onSend = () => {
      if (when === "sent") stopNow();
      return ok({});
    };
    if (when === "before") stopNow();
    const running = env.client.mutate(fixtureContext(), change(), stop.signal);
    const outcome = await env.clock.drive(running);
    const isLate = when === "signing" || when === "sent";
    assert.equal(stop.signal.aborted, true, when);
    assert.equal(code(outcome), isLate ? null : "cancelled", when);
    assert.deepEqual([signed, env.http.requests.length], isLate ? [1, 1] : [0, 0], when);
    assert.equal(env.clock.pending, 0);
  }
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
  const uploadOf = (some: MutationCall["files"] = []) => ({
    ...{ operationId: "workers.versions.create", target: fixtureRef(), files: some },
    body: { metadata: { main_module: "worker.js" } },
  });
  const call = change(uploadOf(files));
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
    client.mutate(fixtureContext(), change({ ...uploadOf(unsafe) })),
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

void test("only the approved request is sent, with nothing but its placeholders filled in", async () => {
  const ACCOUNT = "0123456789abcdef0123456789abcdef";
  const account = fixtureRef({ kind: "account", alias: "main" });
  const id = (fields: object = {}) => ({
    ...{ $id: "account_id", of: { ...account, ...fields } },
  });
  const seen = { $see: "consumer", of: { ...queueRef }, output: "name" };
  const settings = (value: unknown) => ({ body: { settings: value as JsonObject } });
  const wanted = settings({ delivery_delay: 5, of: id(), names: [seen, "b"] });
  const filled = { delivery_delay: 5, of: ACCOUNT, names: ["a", "b"] };
  const tryOut = async (call: MutationCall) => {
    const env = setup();
    env.http.answers.push(ok({}));
    // The same ID, granted in another environment.
    env.directory.add("atlas", { ...account, environment: "production" }, "account_id", ACCOUNT);
    const outcome = await env.clock.drive(env.client.mutate(fixtureContext(), call));
    assert.equal(env.http.requests.length, outcome.status === "ok" ? 1 : 0);
    if (outcome.status !== "ok") {
      assert.ok(!env.audit.events.some(({ kind }) => kind === "intent"));
    }
    return code(outcome);
  };
  assert.equal(await tryOut(change(settings(filled), wanted)), null);

  for (const [name, body] of Object.entries({
    "another ID": { ...filled, of: "f".repeat(32) },
    "no ID": { ...filled, of: null },
    "another value": { ...filled, delivery_delay: 6 },
    "a number as text": { ...filled, delivery_delay: "5" },
    "one more field": { ...filled, extra: 1 },
    "one field less": { delivery_delay: 5, of: ACCOUNT },
    "one more item": { ...filled, names: ["a", "b", "c"] },
    "one item less": { ...filled, names: ["a"] },
    "an object where text was seen": { ...filled, names: [{ a: 1 }, "b"] },
    "a list where text was seen": { ...filled, names: [["a"], "b"] },
    "a line break where text was seen": { ...filled, names: ["a\nb", "b"] },
    "too much where text was seen": { ...filled, names: ["a".repeat(5000), "b"] },
    "a table for a list": { ...filled, names: { 0: "a", 1: "b", length: 2 } },
  })) {
    assert.equal(await tryOut(change(settings(body), wanted)), "plan_mismatch", name);
  }
  for (const [name, bad] of Object.entries({
    "an ID that is not granted": id({ alias: "other" }),
    "an ID of another environment": id({ environment: "production" }),
    "an ID by another name": { ...id(), $id: "zone_id" },
    "an inherited name": { ...id(), $id: "constructor" },
    "a placeholder with more to it": { ...id(), note: "x" },
    "an unknown placeholder": { $env: "HOME" },
  })) {
    const proposal = settings({ ...wanted.body.settings, of: bad as JsonObject });
    assert.equal(await tryOut(change(settings(filled), proposal)), "plan_mismatch", name);
  }

  // Also with a directory that answers for every environment.
  const everywhere = (environment: "development" | "production") => {
    const proposal = settings({ of: id({ environment }) });
    requireProposed(change(settings({ of: ACCOUNT }), proposal), (ref) => ({
      ...{ ref, pathIds: { account_id: ACCOUNT }, grantRevision: "grant-1" },
    }));
  };
  everywhere("development");
  assert.throws(() => {
    everywhere("production");
  }, /not the approved one/);

  const upload = { name: "a.js", contentType: "text/plain", bytes: Buffer.from("a") };
  const good = change({
    ...{ operationId: "workers.versions.create", target: fixtureRef(), files: [upload] },
    body: { metadata: { main_module: "a.js" } },
  });
  assert.equal(await tryOut(good), null);
  const altered: Record<string, Partial<MutationCall>> = {
    "other bytes": { files: [{ ...upload, bytes: Buffer.from("b") }] },
    "another file name": { files: [{ ...upload, name: "b.js" }] },
    "another type": { files: [{ ...upload, contentType: "text/css" }] },
    "no file": { files: [] },
    "two files": { files: [upload, upload] },
    "another target": { target: fixtureRef({ alias: "web" }) },
    "a proposal nobody approved": { proposed: { ...good.proposed, body: {} }, body: {} },
  };
  for (const [name, fields] of Object.entries(altered)) {
    assert.equal(await tryOut({ ...good, ...fields }), "plan_mismatch", name);
  }
  assert.equal(await tryOut({ ...change(), operationId: "queues.create" }), "plan_mismatch");
  // The approval names the digest, but for another operation or target.
  for (const fields of [{ operationId: "queues.create" }, { target: queueRef }]) {
    const step = { ...stepOf(good.proposed), ...fields };
    const binding = { ...good.approval.binding, steps: [step] };
    const call = { ...good, approval: { ...good.approval, binding } };
    assert.equal(await tryOut(call), "plan_mismatch");
  }
});

void test("a signer gets back the request it checked, and one story from every object", () => {
  const { manifest, directory } = setup();
  const context = fixtureContext();
  const url = "https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef";
  const request = {
    method: "PATCH" as const,
    url: `${url}/queues/queue-1`,
    headers: { accept: "application/json", "content-type": "application/json" },
    body: '{"settings":{"delivery_delay":5}}',
  };
  const own = { ...request };
  const checked = requireSignable({ context, manifest, directory, call: change(), request: own });
  assert.deepEqual(checked, request);
  own.url = "https://api.cloudflare.com/client/v4/other";
  assert.equal(checked.url, request.url);

  let asked = 0;
  const settings = {
    get delivery_delay() {
      return (asked += 1) === 1 ? 5 : 9;
    },
  };
  const call = { ...change(), body: { settings } };
  assert.deepEqual(requireSignable({ context, manifest, directory, call, request }), request);
  assert.equal(asked, 1);
});

void test("a signer can check the bytes itself, and gets no call for a read", async () => {
  const { http, clock, client, broker, manifest, directory } = setup();
  const context = fixtureContext();
  const seen: unknown[] = [];
  broker.onSign = (request, call) => {
    seen.push(call);
    if (call === null) return;
    const check = (fields: object, other: Partial<MutationCall> = {}) => {
      requireSignable({
        ...{ context, manifest, directory, call: { ...call, ...other } },
        request: { ...request, ...fields },
      });
    };
    check({});
    for (const fields of [
      ...[{ method: "DELETE" }, { url: `${request.url}?x=1` }, { body: null }, { body: "{}" }],
      ...[{ headers: {} }, { headers: { ...request.headers, "x-extra": "1" } }],
      { headers: { ...request.headers, "content-type": "text/plain" } },
    ]) {
      assert.throws(() => {
        check(fields);
      }, /not the approved request/);
    }
    for (const other of [{ body: {} }, { params: { force: true } }]) {
      assert.throws(() => {
        check({}, other);
      }, /not the approved one/);
    }
  };
  http.answers.push(ok({}));
  assert.equal((await clock.drive(client.mutate(context, change()))).status, "ok");
  http.answers.push(ok({ queue_id: "q" }));
  await clock.drive(client.read(context, { operationId: "queues.get", target: queueRef }));
  assert.equal(seen.length, 2);
  assert.notEqual(seen[0], null);
  assert.equal(seen[1], null);

  // A signer that refuses stops the change before anything is sent.
  broker.onSign = () => {
    throw new ConnectorError("plan_mismatch", "refused by the signer");
  };
  const before = http.requests.length;
  const outcome = await clock.drive(client.mutate(context, change()));
  assert.equal(code(outcome), "plan_mismatch");
  assert.equal(http.requests.length, before);
});
