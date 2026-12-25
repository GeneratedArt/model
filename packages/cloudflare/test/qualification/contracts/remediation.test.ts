import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChangeIntent, ChangeKind } from "../../../src/change/planner/index.ts";
import { networkKinds, type NetworkPolicy } from "../../../src/change/network/index.ts";
import { storageKinds } from "../../../src/change/storage/index.ts";
import { fixtureRef } from "../../../src/core/fixtures/index.ts";
import { advance, evaluate } from "../../../src/findings/engine/index.ts";
import { propose } from "../../../src/findings/remediation/index.ts";
import { RULES } from "../../../src/findings/rules/index.ts";
import { FixtureCloud, setup } from "../../change/support/cloud.ts";
import { context, PROFILE, ref, snapshot, START } from "../../findings/engine/world.ts";
import { CASES } from "../../findings/rules/cases.ts";

const hex = (n: number) => n.toString(16).padStart(32, "0");
const RECORDS = { www: "CNAME", api: "A" } as const;
const POLICY: NetworkPolicy = {
  salt: "synthetic-salt-0123456789-0123456789",
  records: Object.entries(RECORDS).map(([alias, type]) => ({
    ...{ ref: ref("dns_record", alias), label: alias, type },
  })),
  targets: [
    { alias: "web-origin", type: "CNAME", value: "web.origin.example" },
    { alias: "api-origin", type: "A", value: "93.184.216.34" },
  ],
  ...{ routes: [], domains: [], audiences: [], wafRules: [] },
};
/** Each is weaker than any profile asks for, so that there is something to change. */
const WEAK: Readonly<Record<string, string>> = {
  ...{ ssl: "off", min_tls_version: "1.0", always_use_https: "off" },
};
const BUCKETS = ["images", "backups"];
const KINDS = [...networkKinds(POLICY), ...storageKinds([])];

/** A provider with the names of the findings, where every one of them is open. */
function planner(kinds: readonly ChangeKind[]) {
  const [A, Z] = ["/accounts/*", "/zones/*"];
  const cloud = new FixtureCloud({
    [`GET ${Z}`]: () => ({ id: hex(1), name: "shop.example" }),
    [`GET ${Z}/dns_records`]: ({ query }) =>
      Object.entries(RECORDS).flatMap(([alias, type], n) => {
        const name = `${alias}.shop.example`;
        if (name !== query.get("name.exact")) return [];
        const content = type === "A" ? "93.184.216.34" : "web.origin.example";
        return [{ id: hex(10 + n), name, type, content, proxied: false, ttl: 300 }];
      }),
    [`GET ${Z}/workers/routes`]: () => [],
    [`GET ${Z}/settings/*`]: ({ match }) => ({ id: match[1], value: WEAK[match[1] ?? ""] }),
    [`GET ${A}/r2/buckets/*/domains/managed`]: () => ({ enabled: true }),
  });
  const world = setup(kinds, cloud);
  const zone = fixtureRef({ kind: "zone", alias: "shop", scopeAlias: "shop" });
  world.directory.add("atlas", zone, "zone_id", hex(1));
  Object.keys(RECORDS).forEach((alias, n) => {
    world.directory.add("atlas", ref("dns_record", alias), "dns_record_id", hex(10 + n));
  });
  for (const id of Object.keys(WEAK))
    world.directory.add("atlas", ref("zone_setting", id), "setting_id", id);
  for (const name of BUCKETS)
    world.directory.add("atlas", ref("r2_bucket", name, "main"), "bucket_name", name);
  return world;
}

/** Every change that some finding proposes. */
function proposals(): {
  readonly name: string;
  readonly intent: Omit<ChangeIntent, "baselineRef">;
}[] {
  const names = new Set(KINDS.map(({ kind }) => kind));
  return Object.values(CASES)
    .flat()
    .flatMap(({ name, spoil }) => {
      const seen = snapshot({ at: START - 1, ...spoil });
      const evidence = { snapshot: seen, profile: PROFILE, rules: RULES, now: START };
      return advance([], evaluate(seen, PROFILE, RULES, START)).flatMap((finding) => {
        if (finding.status !== "open") return [];
        const { intent, unsupportedChange } = propose(context(), finding, evidence, names);
        assert.equal(unsupportedChange, null, `${name}: nobody plans ${String(unsupportedChange)}`);
        return intent === null ? [] : [{ name, intent }];
      });
    });
}

async function planAll(kinds: readonly ChangeKind[]): Promise<string[]> {
  const planned = new Set<string>();
  for (const { name, intent } of proposals()) {
    const world = planner(kinds);
    const { changeKind, target, desiredSpec } = intent;
    const { plan } = await world.plan(changeKind, target, desiredSpec).catch((error: unknown) => {
      throw new Error(`${name}: ${changeKind} was not planned`, { cause: error });
    });
    assert.ok(plan.steps.length > 0, name);
    assert.deepEqual(world.cloud.changes, [], `${name}: a plan changes nothing`);
    planned.add(`${changeKind} ${target.alias}`);
  }
  return [...planned].sort();
}

// The two sides are written by different people. Each tests its own shape, so a renamed field
// would leave both green and every proposal refused.
void test("the real planner makes a plan for every change that a finding proposes", async (t) => {
  const planned = await planAll(KINDS);
  // Named one by one, so that a proposal that vanishes is missed.
  assert.deepEqual(planned, [
    ...["dns.record api", "dns.record www"],
    ...["r2.public_access backups", "r2.public_access images"],
    ...["zone.setting always_use_https", "zone.setting min_tls_version", "zone.setting ssl"],
  ]);
  t.diagnostic(`synthetic: ${String(planned.length)} proposed changes planned`);
});

void test("a kind that takes the proposal and cannot plan it is found out", async () => {
  for (const broken of ["dns.record", "r2.public_access", "zone.setting"]) {
    const kinds = KINDS.map((kind) =>
      kind.kind === broken ? { ...kind, plan: () => Promise.reject(new Error("broken")) } : kind,
    );
    await assert.rejects(planAll(kinds), new RegExp(`${broken} was not planned`));
  }
});
