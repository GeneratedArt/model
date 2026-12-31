import assert from "node:assert/strict";
import { test } from "node:test";
import { createContext } from "../../src/core/contracts/index.ts";
import { MANIFEST, OperationManifest } from "../../src/core/operations/index.ts";
import {
  openReadHost,
  preflightReadHost,
  readonlyHttps,
  type ReadHostConfig,
  type ReadHostPorts,
} from "../../src/host-readonly/index.ts";
import { Bench, ref } from "../../src/qualification/contracts/transport.ts";
import { CloudflareTransport } from "../../src/core/transport/index.ts";
import { descriptorDigest, type Scope } from "../../src/qualification/certification/index.ts";
import { connectorClock } from "../../src/qualification/mock/index.ts";

const scopeFor = (
  operation: "d1.databases.get" | "d1.databases.list" = "d1.databases.get",
): Scope => {
  const list = operation.endsWith(".list");
  return {
    schemaVersion: 1,
    scopeRef: "host.read",
    mode: "real_read",
    projectKey: "atlas",
    environment: "development",
    accounts: ["alpha"],
    zones: [],
    operations: [{ id: operation, descriptorDigest: descriptorDigest(operation) }],
    grant: { ref: "grant.read", revision: "grant-1", permissions: ["D1 Read"] },
    window: { from: "2026-01-01T00:00:00.000Z", until: "2026-01-01T00:10:00.000Z" },
    requestCap: 20,
    costCap: { micros: 0, currency: "USD" },
    outputRef: "private.host",
    evidenceDigest: MANIFEST.digest,
    trials: null,
    samples: [
      {
        id: "sample",
        operationId: operation,
        target: {
          kind: list ? "account" : "d1_database",
          alias: list ? "alpha" : "gallery",
          scope: "alpha",
        },
        limit: list ? 1 : null,
        pick: "",
      },
    ],
  };
};

function world(operation?: "d1.databases.list") {
  const bench = new Bench((ports) => new CloudflareTransport(ports), { credential: "alpha-read" });
  const caller = bench.context();
  const scope = scopeFor(operation);
  const config: ReadHostConfig = {
    scope,
    preparedBy: "human:builder",
    revision: "a".repeat(40),
    approvedManifest: MANIFEST.digest,
    credentialGeneration: "alpha-read-g1",
  };
  const mutable = {
    active: true,
    by: "human:owner",
    accountAlias: "alpha",
    expiry: scope.window.until,
  };
  const ports: ReadHostPorts = {
    manifest: MANIFEST,
    audit: bench.audit,
    broker: bench.broker,
    directory: bench.directory,
    http: bench.http,
    clock: connectorClock(bench.mock),
    authorizer: {
      authorize: () =>
        Promise.resolve({
          allowed: true,
          reason: "fixture",
          policyRevision: "policy-1",
          grantRevision: bench.directory.revision,
        }),
    },
    attest: (planDigest) =>
      Promise.resolve(
        !mutable.active
          ? null
          : {
              decision: { by: mutable.by, planDigest, expiresAt: mutable.expiry },
              token: {
                status: "active",
                accountAlias: mutable.accountAlias,
                permissions: scope.grant.permissions,
                grantRef: scope.grant.ref,
                grantRevision: bench.directory.revision,
                generation: "alpha-read-g1",
              },
            },
      ),
  };
  const call = {
    operationId: operation ?? "d1.databases.get",
    target: operation === undefined ? ref("d1_database", "gallery") : ref("account", "alpha"),
    ...(operation === undefined ? {} : { limit: 1 }),
  };
  return { bench, caller, config, ports, call, mutable };
}

test("dry preflight and approved synthetic dispatch bind the reviewed operation and data scope", async () => {
  assert.equal(preflightReadHost().state, "disabled");
  const { bench, caller, config, ports, call } = world();
  assert.equal(preflightReadHost(config).state, "reviewable");
  assert.equal(bench.sent, 0);
  const client = openReadHost(config, caller, ports);
  const result = await client.read(caller, call);
  assert.equal(result.status, "ok", JSON.stringify(result.error));
  assert.equal(result.provenance.evidenceClass, "synthetic");
  assert.equal(bench.sent, 1);
  assert.doesNotMatch(JSON.stringify(result), /fixture-credential/);
  assert.throws(() => openReadHost({ ...config, mode: "approved" }, caller, ports), {
    code: "policy_denied",
  });
  assert.throws(
    () =>
      openReadHost(config, caller, {
        ...ports,
        manifest: new OperationManifest([MANIFEST.get(call.operationId)]),
      }),
    { code: "operation_disabled" },
  );
});

test("expired approval, wrong account, stale grants and unapproved callers never acquire a token", async () => {
  for (const reason of [
    "revoked",
    "wrong account",
    "expired",
    "grant",
    "same reviewer",
    "other project",
    "unsupported",
  ]) {
    const { bench, caller, config, ports, call, mutable } = world();
    const client = openReadHost(config, caller, ports);
    if (reason === "revoked") mutable.active = false;
    if (reason === "wrong account") mutable.accountAlias = "beta";
    if (reason === "expired") mutable.expiry = "2025-12-31T23:59:59.000Z";
    if (reason === "grant") bench.directory.revision = "grant-2";
    if (reason === "same reviewer") mutable.by = config.preparedBy;
    const who =
      reason === "other project" ? createContext({ ...caller, projectKey: "foreign" }) : caller;
    const asked = reason === "unsupported" ? { ...call, operationId: "d1.databases.create" } : call;
    const result = await client.read(who, asked);
    assert.ok(result.status === "denied" || result.status === "unavailable", reason);
    assert.equal(bench.sent, 0, reason);
    assert.equal(bench.broker.acquired, 0, reason);
  }
});

test("scoped pagination stops on a changed grant with no request for its next page", async () => {
  const { bench, caller, config, ports, call } = world("d1.databases.list");
  const client = openReadHost(config, caller, ports);
  const one = await client.read(caller, call);
  assert.equal(one.status, "ok", JSON.stringify(one.error));
  assert.ok(one.nextCursor);
  const two = await client.read(caller, { ...call, cursor: one.nextCursor });
  assert.equal(two.status, "ok");
  assert.notDeepEqual(one.data, two.data);
  const sent = bench.sent;
  bench.directory.revision = "grant-2";
  assert.equal((await client.read(caller, { ...call, cursor: one.nextCursor })).status, "denied");
  assert.equal(bench.sent, sent);
});

test("one-origin fetch never follows redirects and malformed or foreign answers supply no data", async () => {
  for (const [status, code] of [
    [302, "redirect_refused"],
    [401, "unauthorized"],
    [403, "forbidden"],
    [429, "rate_limited"],
    [503, "provider_unavailable"],
    [200, "malformed_response"],
  ] as const) {
    const { caller, config, ports, call } = world();
    let sent = 0;
    const http = readonlyHttps((_url, options) => {
      assert.equal(options?.redirect, "manual");
      sent++;
      return Promise.resolve(
        new Response(
          JSON.stringify({
            success: true,
            errors: [],
            result: { uuid: "foreign", account_id: "foreign", secret: "fixture-private-value" },
          }),
          {
            status,
            headers: status === 302 ? { location: "https://elsewhere.test/" } : {},
          },
        ),
      );
    });
    const result = await openReadHost(config, caller, { ...ports, http }).read(caller, call);
    assert.equal(result.error?.code, code, `${status}: ${JSON.stringify(result.error)}`);
    assert.equal(result.data, null);
    assert.ok(sent >= 1 && sent <= 2);
    assert.doesNotMatch(
      JSON.stringify(result),
      /fixture-private-value|elsewhere|fixture-credential/,
    );
    await assert.rejects(
      http.send(
        { method: "GET", url: "https://elsewhere.test/client/v4/", headers: {}, body: null },
        new AbortController().signal,
      ),
      { sent: false },
    );
  }
});

test("withdrawal while an approved reply is in flight withholds the result", async () => {
  const { bench, caller, config, ports, call, mutable } = world();
  const http = {
    ...ports.http,
    synthetic: true,
    async send(...args: Parameters<typeof ports.http.send>) {
      const response = await ports.http.send(...args);
      mutable.active = false;
      return response;
    },
  };
  const result = await openReadHost(config, caller, { ...ports, http }).read(caller, call);
  assert.equal(bench.sent, 1);
  assert.equal(result.error?.code, "policy_denied");
  assert.equal(result.data, null);
  assert.equal(result.provenance.coverage.complete, false);
});
