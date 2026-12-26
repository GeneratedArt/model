import assert from "node:assert/strict";
import { test } from "node:test";
import { ConnectorError, type Context } from "../../../src/core/contracts/index.ts";
import { type Adapter, CATALOGUE, Registry } from "../../../src/mcp/registry/index.ts";
import { account, answer, context, manifest } from "../registry/support.ts";
import { MAIN, never, PLAN, setUp, tick, untilStopped } from "./support.ts";

const done = { attemptRef: "att_12345678", state: "succeeded" };
const code = (o: { error: { code: string } | null }) => o.error?.code;

test("a call is answered and leaves one receipt without its arguments", async () => {
  const { connector, audit, clock } = setUp();
  const outcome = await connector.invoke("get_account", MAIN, context());
  assert.deepEqual([outcome.status, outcome.data], ["ok", account]);
  assert.equal(audit.events.length, 1);
  const [event] = audit.events;
  assert.deepEqual(
    [event?.kind, event?.operationId, event?.status, event?.policyRevision, event?.grantRevision],
    ["result", "tool.get_account", "ok", "policy-1", "grant-1"],
  );
  assert.match(event!.argumentDigest, /^sha256:/);
  assert.doesNotMatch(JSON.stringify(event), /"main"/);
  assert.equal(clock.pending, 0, "no timer is left behind");
});

test("only tools with an adapter and a grant are listed, and the rest cannot be called", async () => {
  const { connector, audit, state } = setUp();
  assert.deepEqual(
    connector.tools(context()).map((t) => t.name),
    ["get_account"],
  );
  const other = await connector.invoke("get_zone", { zoneAlias: "site" }, context());
  assert.deepEqual([code(other), other.error?.reason], ["operation_disabled", "no_adapter"]);
  assert.equal(audit.events.at(-1)?.kind, "decision");
  assert.deepEqual(connector.tools(context({ projectKey: "borealis" })), []);
  assert.deepEqual(connector.tools(context({ principalId: "agent:other" })), []);
  state.grant = null;
  assert.deepEqual(connector.tools(context()), []);
  assert.equal(code(await connector.invoke("get_account", MAIN, context())), "policy_denied");
});

test("a context that the host did not make is refused without a receipt", async () => {
  const { connector, audit, logged } = setUp();
  const forged = JSON.parse(JSON.stringify(context())) as Context;
  const outcome = await connector.invoke("get_account", MAIN, forged);
  assert.deepEqual([code(outcome), outcome.error?.reason], ["policy_denied", "no_context"]);
  assert.deepEqual([audit.events.length, logged], [0, ["call_turned_away"]]);
});

test("a call ends at its deadline, and when the caller gives up", async () => {
  const { connector, clock } = setUp({ get_account: never });
  const late = await clock.drive(connector.invoke("get_account", MAIN, context()));
  assert.equal(code(late), "deadline_exceeded");
  const stop = new AbortController();
  const deadline = new Date(clock.now() + 1000).toISOString();
  const pending = connector.invoke("get_account", MAIN, context({ deadline }), stop.signal);
  await tick();
  stop.abort();
  assert.equal(code(await pending), "cancelled");
  assert.equal(
    code(await connector.invoke("get_account", MAIN, context({ deadline }), stop.signal)),
    "cancelled",
  );
  assert.deepEqual([clock.pending, connector.running], [0, 0]);
});

test("one call too many is refused, and a finished one makes room", async () => {
  let release = () => {};
  const held: Adapter = async () => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return answer(account);
  };
  const { connector } = setUp({ get_account: held }, {}, { concurrentCalls: 1 });
  const first = connector.invoke("get_account", MAIN, context());
  await tick();
  const second = await connector.invoke("get_account", MAIN, context());
  assert.deepEqual([code(second), second.error?.retry], ["rate_limited", "later"]);
  release();
  assert.equal((await first).status, "ok");
  const third = connector.invoke("get_account", MAIN, context());
  await tick();
  release();
  assert.equal((await third).status, "ok");
});

test("an adapter that ignores a stop keeps its place until it ends", async () => {
  let release = () => {};
  const deaf = async () => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return answer(account);
  };
  const { connector } = setUp({ get_account: deaf }, {}, { concurrentCalls: 1 });
  const stop = new AbortController();
  const first = connector.invoke("get_account", MAIN, context(), stop.signal);
  await tick();
  stop.abort();
  assert.equal((await first).data, null);
  assert.equal(connector.running, 0);
  const ask = () => connector.invoke("get_account", MAIN, context());
  assert.equal(code(await ask()), "rate_limited");
  release();
  await tick();
  const next = ask();
  await tick();
  release();
  assert.equal((await next).status, "ok");
});

test("a write has a durable intent before its adapter runs", async () => {
  const order: string[] = [];
  const { connector, audit } = setUp({
    execute_remediation: async () => {
      order.push(...audit.events.map((e) => `${e.kind}:${e.status}`), "adapter");
      return answer(done);
    },
  });
  assert.equal((await connector.invoke("execute_remediation", PLAN, context())).status, "ok");
  assert.deepEqual(order, ["intent:pending", "adapter"]);
  assert.deepEqual(
    audit.events.map((e) => [e.kind, e.approvalRef, e.policyRevision]),
    [
      ["intent", "apr_12345678", "policy-1"],
      ["result", "apr_12345678", "policy-1"],
    ],
  );
});

test("a receipt names the same version and manifest as the provenance", async () => {
  const third = CATALOGUE.map((tool) => ({ ...tool, version: 3 }));
  const { connector, audit, state } = setUp(
    { execute_remediation: async () => answer(done) },
    { registry: new Registry(third, manifest()) },
  );
  await connector.invoke("execute_remediation", PLAN, context());
  const origin = (e: {
    operationId: string;
    operationVersion: number;
    manifestDigest: unknown;
  }) => [e.operationId, e.operationVersion, e.manifestDigest];
  assert.deepEqual(origin(audit.events[0]!), origin(audit.events[1]!));
  state.grant = null;
  for (const tool of ["execute_remediation", "run_shell"]) {
    const { provenance } = await connector.invoke(tool, PLAN, context());
    assert.deepEqual(origin(audit.events.at(-1)!), origin(provenance));
    assert.notEqual(provenance.manifestDigest, null);
  }
  // Both stages of the write named the tool as it is listed.
  assert.deepEqual(origin(audit.events[0]!), origin(audit.events[2]!));
});

test("without a receipt nothing is written, and no answer leaves", async () => {
  let wrote = 0;
  const adapters: Record<string, Adapter> = {
    get_account: async () => answer(account),
    execute_remediation: async () => {
      wrote += 1;
      audit.broken = true;
      return answer(done);
    },
  };
  const { connector, audit, logged, state } = setUp(adapters);
  audit.broken = true;
  const read = await connector.invoke("get_account", MAIN, context());
  assert.deepEqual([code(read), read.data], ["audit_unavailable", null]);
  assert.equal(read.provenance.requests, 1);
  const write = await connector.invoke("execute_remediation", PLAN, context());
  assert.deepEqual([code(write), wrote], ["audit_unavailable", 0]);
  audit.broken = false;
  // It ran, but nobody can prove how it ended.
  const lost = await connector.invoke("execute_remediation", PLAN, context());
  assert.deepEqual([lost.status, wrote], ["unknown", 1]);
  assert.ok(logged.includes("audit_unavailable"));
  state.grant = null;
  assert.equal(code(await connector.invoke("get_account", MAIN, context())), "policy_denied");
});

test("a log that never answers does not hold a call", async () => {
  const { connector, clock } = setUp(undefined, { audit: { append: never } });
  const outcome = await clock.drive(connector.invoke("get_account", MAIN, context()));
  assert.equal(code(outcome), "audit_unavailable");
});

test("a write that is stopped while its intent is stored does not run", async () => {
  let ran = false;
  let stored = () => {};
  const append = () =>
    new Promise<never>((resolve) => {
      stored = () => {
        resolve({} as never);
      };
    });
  const adapter: Adapter = async () => {
    ran = true;
    return answer(done);
  };
  const { connector } = setUp({ execute_remediation: adapter }, { audit: { append } });
  const stop = new AbortController();
  const pending = connector.invoke("execute_remediation", PLAN, context(), stop.signal);
  await tick();
  stop.abort();
  stored();
  await tick();
  stored();
  assert.equal((await pending).status, "unknown");
  await tick();
  assert.equal(ran, false);
});

test("closing ends running calls, refuses new ones and lists nothing", async () => {
  const { connector } = setUp({ get_account: untilStopped });
  const pending = connector.invoke("get_account", MAIN, context());
  await tick();
  assert.equal(await connector.close(), true);
  assert.equal((await pending).error?.reason, "shutting_down");
  const next = await connector.invoke("get_account", MAIN, context());
  assert.equal(next.error?.reason, "shutting_down");
  assert.deepEqual(connector.tools(context()), []);
});

test("closing says so when an adapter still works, before or after its call ended", async () => {
  for (const cancelled of [false, true]) {
    let release = () => {};
    const deaf = async () => {
      await new Promise<void>((resolve) => (release = resolve));
      return answer(account);
    };
    const { connector, clock, logged } = setUp({ get_account: deaf });
    const stop = new AbortController();
    const pending = connector.invoke("get_account", MAIN, context(), stop.signal);
    await tick();
    if (cancelled) {
      stop.abort();
      await pending;
    }
    assert.equal(await clock.drive(connector.close()), false);
    assert.ok(logged.includes("close_timed_out"));
    release();
    await tick();
    assert.equal(await connector.close(), true, "it has ended since");
  }
});

test("closing does not wait for ever", async () => {
  const { connector, clock, logged } = setUp(
    undefined,
    { audit: { append: never } },
    { auditMs: 60_000 },
  );
  const deadline = new Date(clock.now() + 600_000).toISOString();
  const pending = connector.invoke("get_account", MAIN, context({ deadline }));
  await tick();
  assert.equal(await clock.drive(connector.close()), false);
  assert.ok(logged.includes("close_timed_out"));
  await clock.drive(pending);
});

test("an adapter's error keeps its code and not its text", async () => {
  const thrown: Adapter = async () => {
    throw new ConnectorError("conflict", "token hunter2");
  };
  const { connector, audit } = setUp({ get_account: thrown });
  const outcome = await connector.invoke("get_account", MAIN, context());
  assert.equal(code(outcome), "internal_error");
  assert.doesNotMatch(JSON.stringify([outcome, audit.events]), /hunter2/);
});
