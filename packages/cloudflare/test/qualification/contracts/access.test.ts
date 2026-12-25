import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ApprovalUse,
  type Context,
  type Environment,
  type ResourceRef,
  type ProposedCall,
  requestDigest,
  type Risk,
} from "../../../src/core/contracts/index.ts";
import { MANIFEST } from "../../../src/core/operations/index.ts";
import { CloudflareTransport } from "../../../src/core/transport/index.ts";
import {
  ACCOUNTS,
  findLeaks,
  MockCloudflare,
  MockHttpPort,
} from "../../../src/qualification/mock/index.ts";
import { ANY_TOKEN, IdentityWorld, KEYS } from "../identity.ts";

// Real grants, broker, policy, log and transport together, on a provider with two accounts.
// What counts is what reached the provider. Nothing here asks the policy for the right answer.

const ref = (kind: ResourceRef["kind"], alias: string, scopeAlias = alias): ResourceRef => ({
  ...{ kind, alias, scopeAlias, environment: "development" },
});

class Site {
  readonly mock = new MockCloudflare();
  readonly world = new IdentityWorld(this.mock);
  readonly client: CloudflareTransport;

  constructor() {
    const { grants, policy, broker, log } = this.world.identity;
    this.client = new CloudflareTransport({
      ...{ manifest: MANIFEST, http: new MockHttpPort(this.mock), clock: this.world.clock },
      ...{ directory: grants, authorizer: policy, audit: log, broker, random: () => 0.5 },
    });
  }

  /** Two projects, each with its own account, one zone and tokens for reading. */
  static async open(): Promise<Site> {
    const site = new Site();
    const { world } = site;
    world.map([], "atlas", "alpha");
    world.map([], "borealis", "beta");
    world.grant({ principalId: "agent:a", role: "session" });
    const beta = { projectKey: "borealis", accountAlias: "beta", zoneAliases: ["beta-main"] };
    world.grant({ principalId: "agent:b", role: "session", ...beta });
    world.grant({ principalId: "keeper" });
    world.grant({ principalId: "keeper", ...beta });
    await world.credential("read");
    await world.credential(
      "read",
      1,
      { projectKey: "borealis", accountAlias: "beta" },
      "beta-read",
    );
    return site;
  }

  context(projectKey: string, over: Partial<Context> = {}): Context {
    const principalId = projectKey === "atlas" ? "agent:a" : "agent:b";
    return this.world.context({ projectKey, principalId, ...over });
  }

  /** Requests other than the checks of a token. */
  get requests(): number {
    return this.mock.recorder.requests.filter(
      ({ operation }) => operation?.startsWith("tokens.") !== true,
    ).length;
  }
}

const CREDENTIALS: Readonly<Record<string, (site: Site) => unknown>> = {
  "generation 1": () => undefined,
  "generation 2": async ({ world, mock }) => {
    await world.credential("read", 2);
    // The old token is dead. Whoever still sends it gets nothing.
    mock.revoke("alpha-read", 1);
  },
  "generation 2 is only announced": ({ world }) => {
    world.identity.broker.stage("alpha-read", 2);
  },
  revoked: ({ world }) => {
    world.identity.broker.revoke("alpha-read");
  },
  "ended by the provider": ({ mock }) => {
    mock.revoke("alpha-read", 1);
  },
};

test("reads: each project sees its own account and zone, with any good token", async (t) => {
  const zones = ACCOUNTS.flatMap((account) => account.zones.map(({ alias }) => alias));
  const targets = [
    ...ACCOUNTS.map(({ alias }) => ["kv.namespaces.list", ref("account", alias)] as const),
    ...zones.map((alias) => ["dns.records.list", ref("zone", alias)] as const),
  ];
  let allowed = 0;
  let refused = 0;
  for (const [state, arrange] of Object.entries(CREDENTIALS)) {
    const site = await Site.open();
    await arrange(site);
    for (const project of ["atlas", "borealis"]) {
      const own = project === "atlas" ? ["alpha", "alpha-main"] : ["beta", "beta-main"];
      for (const [operationId, target] of targets) {
        const at = `${project} reads ${target.alias}, token ${state}`;
        const before = site.requests;
        const outcome = await site.client.read(site.context(project), { operationId, target });
        const count = site.requests - before;
        const isOwn = own.includes(target.alias);
        const isDead = project === "atlas" && ["revoked", "ended by the provider"].includes(state);
        assert.equal(outcome.status === "ok", isOwn && !isDead, `${at}: ${outcome.status}`);
        // A token that the provider ended is found out only by asking.
        const isAsked = isOwn && !(isDead && state === "revoked");
        assert.equal(count > 0, isAsked, `${at}: ${String(count)} requests`);
        assert.deepEqual(findLeaks(outcome, project === "atlas" ? "alpha" : "beta"), [], at);
        if (isOwn && !isDead) allowed += 1;
        else refused += 1;
      }
    }
    site.mock.verify();
    for (const project of ["atlas", "borealis"]) {
      assert.deepEqual(site.world.identity.log.verify(project).problems, []);
    }
  }
  assert.ok(allowed >= 16 && refused >= 24, `${String(allowed)} and ${String(refused)}`);
  t.diagnostic(`synthetic: ${String(allowed)} reads allowed, ${String(refused)} refused`);
});

// --- Changes ----------------------------------------------------------------------------------

const OPERATION = "dns.records.update";
const body = { content: "192.0.2.77" };
const main = ACCOUNTS[0].zones[0];
const record = ref("dns_record", "home", "alpha-main");

const call = (over: Partial<ProposedCall> = {}): ProposedCall => ({
  ...{ operationId: OPERATION, target: record, params: {}, body, files: [], ...over },
});
/** A step of an approval, for exactly this call. */
const step = (over?: Partial<ProposedCall>) => {
  const { operationId, target } = call(over);
  return { operationId, target, requestDigest: requestDigest(call(over)) };
};

interface Attempt {
  readonly site: Site;
  readonly context: Context;
  /** The binding of a correct approval. */
  readonly use: Omit<ApprovalUse, "approvalRef">;
  readonly send: (approval: ApprovalUse, over?: Partial<Sent>) => Promise<string>;
}
interface Sent {
  readonly context: Context;
  readonly target: ResourceRef;
  readonly body: Record<string, string>;
  readonly consume: boolean;
  /** What the caller says was approved. */
  readonly proposed: Partial<ProposedCall>;
}

async function prepare(principalId = "agent:o", role: "operator" | "session" = "operator") {
  const site = await Site.open();
  const { world, mock } = site;
  const id = mock.store
    .listLatest("dns_record", "alpha", main?.id ?? "")
    .find(({ document }) => document["name"] === main?.name)?.document["id"];
  const other = mock.store
    .listLatest("dns_record", "alpha", main?.id ?? "")
    .find(({ document }) => document["id"] !== id)?.document["id"];
  assert.ok(typeof id === "string" && typeof other === "string");
  const at = (found: string) => [{ name: "dns_record_id", id: found }];
  world.map([
    { ...record, name: null, path: at(id) },
    { ...record, alias: "other", name: null, path: at(other) },
  ]);
  const resourceAliases = ["home", "other"];
  world.grant({ principalId, role, resourceAliases });
  world.grant({ principalId: "agent:p", resourceAliases });
  world.grant({ principalId: "keeper" });
  await world.credential("high");
  const context = world.context({ principalId });
  const { grants, policy } = world.identity;
  const use = {
    binding: {
      planDigest: `sha256:${"5".repeat(64)}`,
      ...{ projectKey: "atlas", requestedBy: principalId },
      ...{ environment: "development" as Environment, risk: "HIGH" as Risk },
      steps: [step()],
      policyRevision: policy.revision,
      grantRevision: grants.view(context)?.revision ?? "",
      expiresAt: world.at(1800),
    },
  };
  const send: Attempt["send"] = async (approval, over = {}) => {
    const { context: from = context, target = record, consume = true } = over;
    if (consume) await policy.consume(from, approval).catch(() => undefined);
    const outcome = await site.client
      .mutate(from, {
        ...{ operationId: OPERATION, target, body: over.body ?? body },
        ...{ approval, beforeDigest: null, proposed: call(over.proposed) },
      })
      .catch(() => ({ status: "threw" }));
    return outcome.status;
  };
  return { site, context, use, send } satisfies Attempt;
}

const refusedApproval = (attempt: () => ApprovalUse): Promise<string> | ApprovalUse => {
  try {
    return attempt();
  } catch {
    return Promise.resolve("not accepted");
  }
};

type Try = (attempt: Attempt) => Promise<string> | string;
const signed =
  (by: keyof typeof KEYS): Try =>
  async ({ site, use, send }) => {
    const found = refusedApproval(() => site.world.approve(use, by));
    return "approvalRef" in found ? send(found) : found;
  };
const bound =
  (change: (attempt: Attempt) => Partial<ApprovalUse["binding"]>): Try =>
  async (attempt) => {
    const { site, use, send } = attempt;
    const binding = { ...use.binding, ...change(attempt) };
    const found = refusedApproval(() => site.world.approve({ binding }));
    return "approvalRef" in found ? send(found) : found;
  };
const good = ({ site, use }: Attempt): ApprovalUse => site.world.approve(use);

/** Each must leave the provider without any change. */
const REFUSED: Readonly<Record<string, Try>> = {
  "no approval at all": ({ use, send }) => send({ approvalRef: `apr_${"0".repeat(32)}`, ...use }),
  "signed by an operator, but the risk needs the owner": signed("operator"),
  "signed by a stranger": signed("stranger"),
  "signed by the office that issues grants": signed("office"),
  "for another plan": ({ use, send, ...rest }) => {
    const approval = good({ use, send, ...rest });
    const binding = { ...use.binding, planDigest: `sha256:${"6".repeat(64)}` };
    return send({ ...approval, binding });
  },
  "for another project": bound(() => ({ projectKey: "borealis" })),
  "for another person": bound(() => ({ requestedBy: "agent:p" })),
  "for another environment": bound(() => ({ environment: "production" })),
  "for less risk than it has": bound(() => ({ risk: "DEV_WRITE" })),
  "for another record": bound(() => ({
    steps: [step({ target: { ...record, alias: "other" } })],
  })),
  "for another operation": bound(() => ({
    steps: [step({ operationId: "dns.records.delete", body: {} })],
  })),
  "for an earlier policy": bound(() => ({ policyRevision: `sha256:${"7".repeat(64)}` })),
  "for an earlier grant": bound(() => ({ grantRevision: `sha256:${"7".repeat(64)}` })),
  "that expired": async (attempt) => {
    const approval = good(attempt);
    await attempt.site.mock.clock.sleep(1_900_000);
    return attempt.send(approval, {
      context: attempt.site.world.context({ principalId: "agent:o" }),
    });
  },
  "that was revoked": (attempt) => {
    const approval = good(attempt);
    attempt.site.world.identity.approvals.revoke(approval.approvalRef);
    return attempt.send(approval);
  },
  "that nobody used up": (attempt) => attempt.send(good(attempt), { consume: false }),
  "used by another person": (attempt) =>
    attempt.send(good(attempt), {
      context: attempt.site.world.context({ principalId: "agent:p" }),
    }),
  "with another body": (attempt) =>
    attempt.send(good(attempt), { body: { content: "198.51.100.1" } }),
  "with another record": (attempt) =>
    attempt.send(good(attempt), { target: { ...record, alias: "other" } }),
  "with another body, and a story that fits it": (attempt) => {
    const other = { content: "198.51.100.1" };
    return attempt.send(good(attempt), { body: other, proposed: { body: other } });
  },
  "with another record, and a story that fits it": (attempt) => {
    const target = { ...record, alias: "other" };
    return attempt.send(good(attempt), { target, proposed: { target } });
  },
  "for a plan that is out of date": (attempt) => {
    attempt.site.world.isCurrent = false;
    return attempt.send(good(attempt));
  },
  "after the grant changed": (attempt) => {
    const approval = good(attempt);
    attempt.site.world.grant({ principalId: "agent:o", resourceAliases: ["home"] });
    return attempt.send(approval);
  },
  "after the token was revoked": (attempt) => {
    const approval = good(attempt);
    attempt.site.world.identity.broker.revoke("alpha-owner");
    return attempt.send(approval);
  },
};

test("changes: only the approved one is made, once", async (t) => {
  const good1 = await prepare();
  const changes = (site: Site) =>
    site.mock.recorder.requests.filter(({ mutation }) => mutation).length;
  const approval = good(good1);
  assert.equal(await good1.send(approval), "ok");
  assert.equal(changes(good1.site), 1);
  // Again: from the same request, from a new one, and in another process of the same person.
  assert.notEqual(await good1.send(approval), "ok");
  const later = good1.site.world.context({ principalId: "agent:o" });
  assert.notEqual(await good1.send(approval, { context: later }), "ok");
  assert.equal(changes(good1.site), 1);

  const statuses: string[] = [];
  for (const [name, attempt] of Object.entries(REFUSED)) {
    const prepared = await prepare();
    const before = prepared.site.mock.store.snapshot();
    const status = await attempt(prepared);
    assert.notEqual(status, "ok", name);
    assert.equal(changes(prepared.site), 0, `${name}: a change was sent`);
    assert.deepEqual(prepared.site.mock.store.snapshot(), before, name);
    assert.deepEqual(prepared.site.world.identity.log.verify("atlas").problems, [], name);
    statuses.push(status);
  }
  t.diagnostic(`synthetic: 1 change allowed and made, ${String(statuses.length)} refused`);
});

test("changes: nobody approves for themselves, and a session cannot take a high risk", async () => {
  for (const [principalId, role] of [
    ["omar", "operator"],
    ["agent:o", "session"],
  ] as const) {
    const attempt = await prepare(principalId, role);
    assert.notEqual(await attempt.send(good(attempt)), "ok", principalId);
    const { requests } = attempt.site.mock.recorder;
    assert.equal(requests.filter(({ mutation }) => mutation).length, 0, principalId);
  }
});

test("the broker accepts every permission that the manifest names", async (t) => {
  const { world } = await Site.open();
  // One token for each kind of use, with all permissions of its operations.
  const names = new Set(MANIFEST.list().flatMap((one) => one.descriptor.permissionCandidates));
  names.delete(ANY_TOKEN);
  await world.credential("dev-write");
  await world.credential("high");
  assert.deepEqual(
    [...names].filter((name) => !world.registered.has(name)),
    [],
  );
  t.diagnostic(`${String(names.size)} permission names accepted`);
});
