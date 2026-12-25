import assert from "node:assert/strict";
import { test } from "node:test";
import { structuredDigest } from "@generatedart/contracts";
import { PlanJournal } from "../../../src/change/planner/index.ts";
import { networkKinds } from "../../../src/change/network/index.ts";
import type { Outcome, ResourceRef } from "../../../src/core/contracts/index.ts";
import {
  advance,
  evaluate,
  type Finding,
  parseSnapshot,
  profileDigest,
  type SecuritySnapshot,
  snapshotDigest,
} from "../../../src/findings/engine/index.ts";
import { parseProfile, RULES, type SecurityProfile } from "../../../src/findings/rules/index.ts";
import type { ResourceMap } from "../../../src/identity/grants/index.ts";
import { CATALOGUE, schemaProblems } from "../../../src/mcp/registry/index.ts";
import {
  CHANGE_TOOL_IDS,
  connectorPorts,
  FINDING_TOOL_IDS,
  findingRefFor,
  type FindingsSource,
  withFindings,
} from "../../../src/mcp/server/index.ts";
import { planOf } from "../../../src/mcp/server/plan-view.ts";
import { add, PROFILE, set, snapshot, type Spoil } from "../../findings/engine/world.ts";
import { answer, grant, id, ref } from "../../identity/grants/world.ts";
import { setUp } from "./hosted.ts";

// Findings through the whole connector, with the real engine, rules, policy and grants. The
// evidence is the invented project of the engine's own tests, under the names of these grants.

const ours = (value: unknown): unknown =>
  JSON.parse(
    JSON.stringify(value)
      .replaceAll('"atlas"', '"alpha"')
      .replaceAll('"shop"', '"main-zone"')
      .replaceAll('"main"', '"shared"')
      // Another resource of these grants has that name.
      .replaceAll('"alias":"api"', '"alias":"api-host"')
      .replaceAll("2026-01-10T", "2026-12-01T"),
  );
const profile = parseProfile(ours(PROFILE));
const AT = Date.parse("2026-12-01T12:00:00.000Z");
type Mapped = ResourceMap["resources"][number];
const mapped = (one: ResourceRef): Mapped => ({
  ...{ ...one, name: null },
  path: [{ name: "own_id", id: `own-${one.alias}` }],
});
/** Everything that the evidence names, once. `www` is in the map already. */
const known = (spoil: Spoil): Mapped[] => {
  const { sections } = parseSnapshot(ours(snapshot(spoil)));
  const refs = sections.flatMap(({ items }) => items.map(({ resource }) => resource));
  const own = refs.filter(({ kind, alias }) => kind !== "account" && alias !== "www");
  const orders = ref({ kind: "d1_database", alias: "orders" });
  return [...new Map([...own, orders].map((one) => [one.alias, mapped(one)])).values()];
};
const second = {
  ...{ alias: "second-zone", accountAlias: "shared" },
  ...{ id: id("zone second"), name: "second.example" },
};

type Value = { name: string; value: string };
interface Row {
  findingRef: string;
  rule: string;
  condition: string;
  resourceAlias: string;
  scopeAlias: string;
  severity: string;
  status?: string;
  acceptedUntil?: string | null;
  moreItems: number;
  result?: string;
  actual: Value[];
  expected: Value[];
}
interface Report {
  observedFrom: string | null;
  snapshotDigest: string;
  profileDigest: string;
  ruleSetVersion: string;
  findings: Row[];
  coverage: { rule: string; scopeAlias: string; state: string; missing: string[] }[];
}
interface Proposal {
  by: string;
  summary: string;
  profileDigest: string;
  moreItems: number;
  audience: string;
  resourceAlias: string;
  change: { kind: string; to: object } | null;
  unsupportedChange: string | null;
  steps: string[];
}

const weak: Spoil = {
  rows: (rows) => {
    set("zone_settings", "ssl", { value: "flexible" })(rows);
    set("zone_settings", "min_tls_version", { value: "1.0" })(rows);
    set("dns_records", "www", { proxied: false })(rows);
    set("r2_buckets", "images", { managedDomain: true })(rows);
  },
};
const WANTED = {
  allowedToolIds: [...FINDING_TOOL_IDS, ...CHANGE_TOOL_IDS],
  allowedOperationIds: [
    ...["findings.inspect", "findings.evaluate", "change.plan"],
    ...["zones.get", "dns.records.list", "workers.routes.list"],
  ],
};

async function world(spoil: Spoil = weak, over: Parameters<typeof grant>[0] = {}) {
  let evidence = parseSnapshot(ours(snapshot(spoil)));
  const kept = new Map([[snapshotDigest(evidence), evidence]]);
  const profiles = new Map<string, SecurityProfile>([[profileDigest(profile), profile]]);
  let isEmpty = false;
  let last: ReturnType<FindingsSource["report"]> = evaluate(evidence, profile, RULES, AT);
  let findings: readonly Finding[] = advance([], last);
  const store: FindingsSource = {
    snapshot: (_, digest) => kept.get(digest) ?? null,
    profile: (_, digest) => profiles.get(digest) ?? null,
    findings: () => findings,
    report: () => last,
    current: () =>
      isEmpty ? null : { snapshot: snapshotDigest(evidence), profile: profileDigest(profile) },
  };
  const record = ref({ kind: "dns_record", alias: "www", scopeAlias: "main-zone" });
  const kinds = networkKinds({
    ...{ salt: "s".repeat(32), routes: [], domains: [], audiences: [], wafRules: [] },
    records: [{ ref: record, label: "www", type: "CNAME" }],
    targets: [{ alias: "web-origin", type: "CNAME", value: "origin.example.test" }],
  });
  const journal = new PlanJournal(":memory:");
  const resources = known(spoil);
  const wanted = {
    ...{ ...WANTED, zoneAliases: ["main-zone", "second-zone"] },
    resourceAliases: ["api-dev", "www", ...resources.map(({ alias }) => alias)],
  };
  const host = await setUp({ ...wanted, ...over }, resources, {
    zones: [second],
    permissions: ["DNS Read", "Zone Read", "Workers Routes Read"],
    findings: { store },
    changes: { kinds, journal },
  });
  return {
    ...host,
    findings: () => findings,
    setFindings: (next: readonly Finding[]) => void (findings = next),
    setEvidence: (next: SecuritySnapshot) => {
      evidence = next;
      kept.set(snapshotDigest(next), next);
    },
    profiles,
    ...{ store, journal },
    setReport: (next: typeof last) => void (last = next),
    resources: wanted.resourceAliases,
    forget: () => void (isEmpty = true),
  };
}
function dataOf(outcome: Outcome<unknown>): unknown {
  assert.notEqual(outcome.data, null, JSON.stringify(outcome));
  return outcome.data;
}
const rowsOf = (outcome: Outcome<unknown>) => (dataOf(outcome) as { findings: Row[] }).findings;
const zone = { scopeAlias: "main-zone" };
const account = { scopeAlias: "shared" };

test("findings are listed by scope and severity, page by page, without a request", async () => {
  const w = await world();
  const got = await w.invoke("inspect_security_findings", zone);
  assert.equal(got.status, "ok", JSON.stringify(got));
  const findings = rowsOf(got);
  const rules = findings.map(({ rule }) => rule).sort();
  assert.deepEqual([...new Set(rules)].length, rules.length);
  assert.ok(rules.includes("cf.tls.ssl_mode") && rules.includes("cf.dns.origin_exposed"));
  assert.ok(findings.every((one) => one.scopeAlias === "main-zone" && one.status === "open"));
  const ssl = findings.find(({ rule }) => rule === "cf.tls.ssl_mode")!;
  assert.deepEqual(ssl.actual, [{ name: "ssl", value: "flexible" }]);
  assert.match(ssl.findingRef, /^finding_[\w-]{22}$/);
  assert.equal(w.http.requests.length, 0);
  assert.equal(got.provenance.evidenceClass, "synthetic");

  const first = await w.invoke("inspect_security_findings", { ...zone, limit: 1 });
  assert.equal(rowsOf(first).length, 1);
  assert.notEqual(first.nextCursor, null);
  const seen = [...rowsOf(first)];
  for (let cursor = first.nextCursor; cursor !== null;) {
    const next = await w.invoke("inspect_security_findings", { ...zone, limit: 1, cursor });
    seen.push(...rowsOf(next));
    cursor = next.nextCursor;
  }
  assert.deepEqual(
    seen.map((one) => one.findingRef).sort(),
    findings.map((one) => one.findingRef).sort(),
  );
  const worst = await w.invoke("inspect_security_findings", { ...zone, severity: "critical" });
  assert.ok(rowsOf(worst).length < findings.length);
  const bucket = await w.invoke("inspect_security_findings", account);
  assert.ok(rowsOf(bucket).every((o) => o.scopeAlias === "shared"));
});

test("a snapshot is checked again, and what was not seen is a gap", async () => {
  const w = await world({ ...weak, without: ["waf_rules"] });
  const got = await w.invoke("audit_security_configuration", zone);
  assert.equal(got.status, "partial");
  const { missing } = got.provenance.coverage;
  assert.ok(missing.includes("cf.waf.required_rulesets: waf_rules/not_read"), missing.join());
  assert.ok(!missing.includes("withheld"));
  const report = dataOf(got) as Report;
  assert.ok(report.findings.every((one) => one.scopeAlias === "main-zone"));
  assert.ok(report.coverage.every((one) => one.scopeAlias === "main-zone"));
  // Known problems first, then what is not known.
  const results = report.findings.map(({ result }) => result);
  assert.deepEqual(results, results.toSorted());
  assert.ok(results.includes("fail") && results.includes("unknown"));
  const known = report.findings.filter(({ result }) => result === "fail");
  const levels = known.map(({ severity }) =>
    ["critical", "high", "medium", "low"].indexOf(severity),
  );
  assert.ok(new Set(levels).size > 1);
  assert.deepEqual(levels, levels.toSorted());

  const { snapshotDigest: snapshotIs, profileDigest: profileIs, ruleSetVersion } = report;
  const same = { ...zone, snapshotDigest: snapshotIs, profileDigest: profileIs };
  const again = await w.invoke("evaluate_security_snapshot", { ...same, ruleSetVersion });
  assert.deepEqual(rowsOf(again), report.findings);
  const none = `sha256:${"0".repeat(64)}`;
  for (const [change, code] of [
    [{ ruleSetVersion: none }, "conflict"],
    [{ ruleSetVersion, snapshotDigest: none }, "policy_denied"],
    [{ ruleSetVersion, profileDigest: none }, "policy_denied"],
  ] as const) {
    const refused = await w.invoke("evaluate_security_snapshot", { ...same, ...change });
    assert.deepEqual([refused.data, refused.error?.code], [null, code]);
    const { complete, missing: gaps } = refused.provenance.coverage;
    assert.deepEqual([complete, gaps], [false, ["result"]]);
  }
});

test("the evidence that a caller names is the one that is used", async () => {
  const w = await world();
  const old = dataOf(await w.invoke("audit_security_configuration", zone)) as Report;
  const { snapshotDigest: snapshotIs, profileDigest: profileIs } = old;
  w.setEvidence(parseSnapshot(ours(snapshot({}))));
  assert.deepEqual(rowsOf(await w.invoke("audit_security_configuration", zone)), []);
  const named = { ...zone, snapshotDigest: snapshotIs };
  assert.deepEqual(rowsOf(await w.invoke("audit_security_configuration", named)), old.findings);

  const second = parseProfile({ ...profile, revision: 3 });
  w.profiles.set(profileDigest(second), second);
  const asked = { ...named, profileDigest: profileDigest(second) };
  const by = dataOf(await w.invoke("audit_security_configuration", asked)) as Report;
  assert.equal(by.profileDigest, asked.profileDigest);

  // Without a present state, only both names lead anywhere.
  w.forget();
  const none = await w.invoke("audit_security_configuration", named);
  assert.deepEqual([none.error?.code, none.error?.reason], ["not_found", "no_evidence"]);
  const both = { ...named, profileDigest: profileIs };
  assert.deepEqual(rowsOf(await w.invoke("audit_security_configuration", both)), old.findings);

  // A store that gives another profile than the one that was asked for.
  const lax = parseProfile({ ...profile, revision: 2 });
  w.profiles.set(profileIs, lax);
  const other = await w.invoke("audit_security_configuration", both);
  assert.deepEqual([other.data, other.error?.code], [null, "conflict"]);
});

test("a finding says until when it is accepted, and how many items share it", async () => {
  const w = await world();
  const [first] = w.findings().filter((one) => one.scopeAlias === "main-zone");
  const expiresAt = "2026-12-31T00:00:00.000Z";
  const accepted: Finding = {
    ...{ ...first!, status: "accepted", others: [{ ssl: "off" }, { ssl: null }] },
    disposition: {
      ...{ decision: "accepted_risk", source: "person", by: "person:owner", reason: "planned" },
      ...{ evidenceRef: "ref_example01", decidedAt: "2026-12-01T00:00:00.000Z", expiresAt },
    },
  };
  w.setFindings([accepted]);
  const got = await w.invoke("inspect_security_findings", zone);
  const [row] = rowsOf(got);
  assert.deepEqual([row?.status, row?.acceptedUntil, row?.moreItems], ["accepted", expiresAt, 2]);
  // Who accepted it is not for a model.
  assert.doesNotMatch(JSON.stringify(got), /person:owner/);
});

test("a clean project has no finding, and says that everything was seen", async () => {
  const w = await world({});
  const got = await w.invoke("audit_security_configuration", account);
  assert.equal(got.status, "ok", JSON.stringify(got.provenance));
  assert.deepEqual(rowsOf(got), []);
});

test("a caller sees only what the grant holds", async () => {
  const w = await world(weak, { zoneAliases: [] });
  const refused = await w.invoke("inspect_security_findings", zone);
  assert.deepEqual([refused.data, refused.error?.code], [null, "policy_denied"]);
  const got = await w.invoke("audit_security_configuration", account);
  assert.equal(got.status, "ok", JSON.stringify(got.provenance));
  assert.doesNotMatch(JSON.stringify(got), /main-zone|flexible|web-origin/);
  // A finding of the zone does not exist for this caller.
  const hidden = w.findings().find((one) => one.scopeAlias === "main-zone")!;
  const input = { ...account, findingRef: findingRefFor(hidden.findingRef) };
  const none = await w.invoke("create_remediation_plan", input);
  const other = { ...account, findingRef: findingRefFor(`fnd_${"0".repeat(32)}`) };
  const same = await w.invoke("create_remediation_plan", other);
  assert.deepEqual([none.data, none.error?.code], [null, "not_found"]);
  assert.deepEqual(none.error, same.error);

  const noTool = await world(weak, { allowedOperationIds: [] });
  const denied = await noTool.invoke("inspect_security_findings", zone);
  assert.deepEqual([denied.data, denied.error?.code], [null, "policy_denied"]);
  const stranger = { projectKey: "beta", principalId: "model-b" };
  assert.equal((await w.invoke("inspect_security_findings", zone, stranger)).data, null);
});

test("a finding leads to a proposal, and that to a plan that nobody approved", async () => {
  const w = await world();
  const exposed = w.findings().find((one) => one.rule.id === "cf.dns.origin_exposed")!;
  const findingRef = findingRefFor(exposed.findingRef);
  const got = await w.invoke("create_remediation_plan", { ...zone, findingRef });
  const proposal = dataOf(got) as Proposal;
  assert.equal(got.status, "ok", JSON.stringify(got.provenance));
  assert.deepEqual([proposal.by, proposal.audience], ["change", "private"]);
  assert.ok(proposal.steps.length > 0);
  assert.deepEqual(proposal.change, {
    kind: "dns.record",
    to: { pointsTo: "web-origin", ttl: 1, proxied: true },
  });
  assert.equal(w.http.requests.length, 0);

  // The planner takes the change as it is.
  const { respond } = w.http;
  const present = {
    ...{ id: id("alpha www"), type: "CNAME", name: "www.example.test" },
    ...{ content: "origin.example.test", ttl: 1, proxied: false },
  };
  w.http.respond = (request, signal) => {
    const last = new URL(request.url).pathname.split("/").at(-1);
    const result = { dns_records: [present], routes: [] }[last ?? ""];
    if (!result) return respond(request, signal);
    const total = result.length;
    const result_info = { page: 1, per_page: 100, count: total, total_count: total };
    return Promise.resolve(
      answer({
        ...{ success: true, errors: [], result },
        result_info: { ...result_info, total_pages: 1 },
      }),
    );
  };
  const at = { ...zone, resourceAlias: proposal.resourceAlias };
  const start = await w.invoke("get_change_baseline", { ...at, changeKind: "dns.record" });
  const { baselineRef } = dataOf(start) as { baselineRef: string };
  const { change } = proposal;
  const made = await w.invoke("configure_resource", { ...at, baselineRef, findingRef, change });
  const plan = dataOf(made) as { state: string; planDigest: string };
  assert.equal(plan.state, "validated");
  // The planner keeps the reference that the findings themselves use.
  const { planRef } = dataOf(made) as { planRef: string };
  const { plan: kept } = w.journal.load("alpha", planOf(planRef))!;
  assert.equal(kept.intent?.findingRef, exposed.findingRef);
  assert.ok(w.http.requests.every(({ method }) => method === "GET"));

  // This host plans no such change, so the proposal says it and offers nothing.
  const open = w.findings().find((one) => one.resource.kind === "r2_bucket")!;
  const other = { ...account, findingRef: findingRefFor(open.findingRef) };
  const { change: none, unsupportedChange } = dataOf(
    await w.invoke("create_remediation_plan", other),
  ) as Proposal;
  assert.deepEqual([none, unsupportedChange], [null, "r2.public_access"]);
});

test("a proposal needs an open finding that the evidence still shows", async () => {
  const w = await world();
  const ssl = w.findings().find((one) => one.rule.id === "cf.tls.ssl_mode")!;
  const input = { ...zone, findingRef: findingRefFor(ssl.findingRef) };
  const code = async () => (await w.invoke("create_remediation_plan", input)).error?.code;
  w.setFindings([{ ...ssl, status: "resolved" }]);
  assert.equal(await code(), "conflict");
  w.setFindings([]);
  assert.equal(await code(), "not_found");
  w.setFindings([ssl]);
  w.setEvidence(parseSnapshot(ours(snapshot({}))));
  assert.equal(await code(), "stale_state");
  assert.equal(
    (await w.invoke("create_remediation_plan", { ...zone, findingRef: "plan_AAAAAAAA" })).error
      ?.code,
    "invalid_request",
  );
});

const gapsOf = (outcome: Outcome<unknown>) => outcome.provenance.coverage.missing;

test("a zone that nobody checked is a gap and not a clean result", async () => {
  const w = await world();
  const unchecked = { scopeAlias: "second-zone" };
  for (const tool of ["audit_security_configuration", "inspect_security_findings"]) {
    const got = await w.invoke(tool, unchecked);
    assert.equal(got.status, "partial", tool);
    assert.deepEqual(gapsOf(got), ["scope: not_checked"]);
    assert.deepEqual(rowsOf(got), []);
    // The other zone was read, and that says nothing about this one.
    assert.equal((dataOf(got) as Report).observedFrom, null);
  }
});

test("a list of findings says what the evaluation behind it did not see", async () => {
  const w = await world({
    states: { dns_records: "denied", zone_settings: "denied", waf_rules: "denied" },
  });
  const all = await w.invoke("inspect_security_findings", zone);
  assert.ok(rowsOf(all).every(({ status }) => status === "unknown"));
  // Most of them are below this severity, and the gap stays.
  const worst = await w.invoke("inspect_security_findings", { ...zone, severity: "critical" });
  assert.equal(rowsOf(worst).length, 0);
  for (const got of [all, worst]) {
    assert.equal(got.status, "partial");
    assert.ok(gapsOf(got).includes("findings: unknown"));
    assert.ok(gapsOf(got).includes("cf.tls.ssl_mode: zone_settings/denied"));
  }
  assert.equal((await w.invoke("inspect_security_findings", account)).status, "ok");

  const clean = await world({});
  const inspect = async () => {
    const got = await clean.invoke("inspect_security_findings", zone);
    return [got.status, ...gapsOf(got)];
  };
  assert.deepEqual(await inspect(), ["ok"]);
  const good = clean.store.report(clean.world.context())!;
  const { digest: _, ...content } = good;
  const sealed = (over: object) => {
    const next = { ...content, ...over };
    return { ...next, digest: structuredDigest("cloudflare-security-report/v1", next) };
  };
  for (const [report, gap] of [
    [null, "evaluation: none"],
    [{ ...good, findings: [], coverage: [] }, "evaluation: not_usable"],
    [sealed({ projectKey: "beta" }), "evaluation: not_usable"],
    [sealed({ environment: "production" }), "evaluation: not_usable"],
    [sealed({ evaluatedAt: "2026-11-30T11:59:59.000Z" }), "evaluation: stale"],
    [sealed({ evaluatedAt: "2026-12-02T12:00:00.000Z" }), "evaluation: stale"],
    [sealed({ ruleSetVersion: `sha256:${"0".repeat(64)}` }), "evaluation: other_rules"],
    [sealed({ snapshotDigest: `sha256:${"0".repeat(64)}` }), "evaluation: not_current"],
    [sealed({ profileDigest: `sha256:${"0".repeat(64)}` }), "evaluation: not_current"],
    [
      sealed({
        coverage: good.coverage.map((one) => ({
          ...one,
          observedFrom: "2026-11-30T11:59:59.000Z",
        })),
      }),
      "evaluation: stale",
    ],
  ] as const) {
    clean.setReport(report);
    assert.deepEqual(await inspect(), ["partial", gap]);
  }
});

test("a list that lacks what the last evaluation found is not complete", async () => {
  const w = await world();
  const inspect = () => w.invoke("inspect_security_findings", zone);
  assert.equal((await inspect()).status, "ok");
  const own = w.findings();
  const ssl = own.find((one) => one.rule.id === "cf.tls.ssl_mode")!;
  for (const list of [[], own.filter((one) => one !== ssl)]) {
    w.setFindings(list);
    const got = await inspect();
    assert.deepEqual([got.status, ...gapsOf(got)], ["partial", "findings: incomplete"]);
  }
  // Resolved since then is still in the list.
  w.setFindings(own.map((one) => (one === ssl ? { ...one, status: "resolved" } : one)));
  assert.equal((await inspect()).status, "ok");
  // An entry that the last evaluation did not carry on.
  const older = { ...ssl, lastSeenAt: "2026-12-01T11:00:00.000Z" };
  w.setFindings(own.map((one) => (one === ssl ? older : one)));
  assert.deepEqual(gapsOf(await inspect()), ["findings: incomplete"]);
  // A later evaluation could not look. The known problem stays, and so does its date.
  const unread: Spoil = {
    rows: (rows) => {
      weak.rows?.(rows);
      set("zone_settings", "ssl", { value: null })(rows);
    },
  };
  const blind = parseSnapshot(ours(snapshot(unread)));
  const later = evaluate(blind, profile, RULES, AT);
  const before = own.map((one) => ({ ...one, lastSeenAt: "2026-12-01T11:00:00.000Z", events: [] }));
  w.setEvidence(blind);
  w.setReport(later);
  const carried = advance(before, later);
  w.setFindings(carried);
  assert.ok(!gapsOf(await inspect()).includes("findings: incomplete"));
  const agreed = (one: Finding): Finding => ({ ...one, status: "accepted" });
  w.setFindings(carried.map(agreed));
  assert.ok(!gapsOf(await inspect()).includes("findings: incomplete"));
  // A problem that was resolved, and that nobody can rule out now.
  const done = (one: Finding): Finding =>
    one.findingRef === ssl.findingRef ? { ...one, status: "resolved" } : one;
  w.setFindings(carried.map(done));
  assert.ok(gapsOf(await inspect()).includes("findings: incomplete"));
  w.setFindings(carried.filter((one) => one.findingRef !== ssl.findingRef));
  assert.ok(gapsOf(await inspect()).includes("findings: incomplete"));
  w.setReport(evaluate(parseSnapshot(ours(snapshot(weak))), profile, RULES, AT));
  // Newer evidence that nobody evaluated.
  w.setFindings(own);
  w.setEvidence(parseSnapshot(ours(snapshot({}))));
  assert.deepEqual(gapsOf(await inspect()), ["evaluation: not_current"]);
  w.forget();
  assert.deepEqual(gapsOf(await inspect()), ["evaluation: not_current"]);
});

test("evidence is read once, and a change of it during a call is noticed", async () => {
  const w = await world();
  const { snapshot: from, profile: by } = w.store;
  let reads = 0;
  const audit = () => w.invoke("audit_security_configuration", zone);
  Object.assign(w.store, {
    snapshot: (...given: Parameters<typeof from>) => {
      reads++;
      return from(...given);
    },
  });
  assert.equal((await audit()).status, "ok");
  assert.equal(reads, 1);
  // A store that gives its own object away and changes it while policy is asked again.
  const change = (live: object, over: object) => {
    queueMicrotask(() => Object.assign(live, over));
    return live;
  };
  const { sections: clean } = parseSnapshot(ours(snapshot({})));
  Object.assign(w.store, {
    snapshot: (...given: Parameters<typeof from>) =>
      change({ ...(from(...given) as SecuritySnapshot) }, { sections: clean }),
  });
  assert.equal((await audit()).error?.reason, "evidence_changed");
  Object.assign(w.store, {
    snapshot: from,
    profile: (...given: Parameters<typeof by>) => change({ ...by(...given) }, { revision: 9 }),
  });
  assert.equal((await audit()).error?.reason, "evidence_changed");
});

test("a resource that the grant does not name stays out of every answer", async () => {
  const spoil: Spoil = {
    rows: (rows) => {
      weak.rows?.(rows);
      set("worker_bindings", "shop-api", { target: "demo-db" })(rows);
      set("access_policies", "admin-staff", { include: ["email"] })(rows);
    },
  };
  const all = await world(spoil);
  const open = all.findings().find((one) => one.resource.alias === "images")!;
  const names = (hidden: string[]) => all.resources.filter((one) => !hidden.includes(one));
  const w = await world(spoil, {
    resourceAliases: names(["images", "ssl", "orders", "admin"]),
  });
  for (const tool of ["inspect_security_findings", "audit_security_configuration"]) {
    for (const scope of [zone, account]) {
      const got = await w.invoke(tool, scope);
      assert.equal(got.status, "partial");
      assert.ok(gapsOf(got).includes("resources: not_granted"));
      assert.ok(gapsOf(got).includes("finding/names"));
      assert.doesNotMatch(JSON.stringify(got), /"(?:images|ssl|flexible|orders|demo-db|admin)"/);
      assert.ok(rowsOf(got).length > 0);
    }
    const target = rowsOf(await w.invoke(tool, account)).find(({ condition }) =>
      condition.endsWith("_other_target"),
    )!;
    assert.deepEqual(target.actual.at(-1), { name: "target", value: "(not granted)" });
    assert.deepEqual(target.expected, [{ name: "target", value: "(not granted)" }]);
  }
  // The stored findings alone say it too, whatever the report behind them was.
  w.setReport(null);
  const bare = await w.invoke("inspect_security_findings", account);
  assert.ok(gapsOf(bare).includes("resources: not_granted"));
  // A page is full although something in between is hidden.
  const page = await w.invoke("inspect_security_findings", { ...account, limit: 1 });
  assert.equal(rowsOf(page).length, 1);
  const hidden = { ...account, findingRef: findingRefFor(open.findingRef) };
  const refused = await w.invoke("create_remediation_plan", hidden);
  assert.deepEqual([refused.data, refused.error?.reason], [null, "no_such_finding"]);
  // With the grant, the same names are there.
  const seen = JSON.stringify(await all.invoke("audit_security_configuration", account));
  assert.match(seen, /"images"/);
  assert.match(seen, /"orders"/);
});

test("a grant that gets narrower during a call counts at once", async () => {
  const w = await world();
  const { policy } = w.identity;
  const real = policy.authorize.bind(policy);
  // So that nothing else notices what is hidden.
  w.setReport(null);
  let asked = 0;
  policy.authorize = async (request) => {
    const decision = await real(request);
    // Right after the engine has asked for the last time.
    if (request.descriptor.id === "findings.inspect" && ++asked === 2)
      w.world.load(
        grant({
          ...{ ...WANTED, revision: 2, zoneAliases: ["main-zone"] },
          resourceAliases: w.resources.filter((alias) => alias !== "ssl"),
        }),
      );
    return decision;
  };
  const got = await w.invoke("inspect_security_findings", zone);
  assert.equal(asked, 2);
  assert.doesNotMatch(JSON.stringify(got), /ssl_mode_too_weak|flexible/);
  assert.ok(rowsOf(got).length > 0);
  assert.ok(gapsOf(got).includes("resources: not_granted"));
});

test("a name in a value is shown only if its kind is known and granted", async () => {
  const spoil: Spoil = {
    rows: (rows) => {
      set("worker_bindings", "shop-api", { kind: "novel", target: "orders" })(rows);
      set("worker_bindings", "shop-api", { kind: "d1", target: "not_granted" }, 1)(rows);
      set("waf_rules", "managed", { action: "skip" })(rows);
    },
  };
  const target = async (w: Awaited<ReturnType<typeof world>>, end: string) => {
    const rows = rowsOf(await w.invoke("audit_security_configuration", account));
    const row = rows.find((one) => one.condition.endsWith(end));
    return row?.actual.find(({ name }) => name === "target")?.value;
  };
  const profileOf = (w: Awaited<ReturnType<typeof world>>) => {
    const text = JSON.stringify(profile).replace('"target":"orders"', '"target":"other-db"');
    const next = parseProfile(JSON.parse(text));
    w.profiles.set(profileDigest(next), next);
    return { ...account, profileDigest: profileDigest(next) };
  };
  const w = await world(spoil);
  assert.equal(await target(w, "MODE_leaves_project"), "not_granted");
  // `orders` is granted, but nobody knows what this kind points at.
  const other = await w.invoke("audit_security_configuration", profileOf(w));
  const novel = rowsOf(other).find(({ condition }) => condition === "binding_DB_other_target");
  assert.deepEqual(novel?.actual.at(-1), { name: "target", value: "(not granted)" });

  const skip = async (from: typeof w) =>
    rowsOf(await from.invoke("audit_security_configuration", zone))
      .find(({ rule }) => rule === "cf.waf.unapproved_skip")
      ?.actual.find(({ name }) => name === "ruleset")?.value;
  assert.equal(await skip(w), "managed");
  // The rule is granted, and the ruleset that it belongs to is not.
  const foreign = await world({
    rows: (rows) => {
      spoil.rows?.(rows);
      set("waf_rules", "managed", { ruleset: "strange" })(rows);
    },
  });
  assert.equal(await skip(foreign), "(not granted)");
});

test("a rule about accounts says nothing about a zone", async () => {
  const w = await world({});
  const { sections, ...rest } = parseSnapshot(ours(snapshot({})));
  const only = { ...rest, sections: sections.filter((one) => one.scopeAlias === "main-zone") };
  w.setEvidence(parseSnapshot(only));
  const zones = parseProfile({ ...profile, accounts: [] });
  w.profiles.set(profileDigest(zones), zones);
  const wish = { ...zone, profileDigest: profileDigest(zones) };
  const got = await w.invoke("audit_security_configuration", wish);
  assert.deepEqual([got.status, ...gapsOf(got)], ["ok"]);
  // The account has rules, and none of them had anything to look at.
  const none = await w.invoke("audit_security_configuration", { ...wish, ...account });
  assert.equal(none.status, "partial");
});

const accept = (finding: Finding, expiresAt: string): Finding => ({
  ...{ ...finding, status: "accepted" },
  disposition: {
    ...{ decision: "accepted_risk", source: "person", by: "person:owner", reason: "planned" },
    ...{ evidenceRef: "ref_example01", decidedAt: "2026-11-01T00:00:00.000Z", expiresAt },
  },
});

test("an acceptance is shown in the audit, and ends on its day", async () => {
  const w = await world();
  const ssl = w.findings().find((one) => one.rule.id === "cf.tls.ssl_mode")!;
  const input = { ...zone, findingRef: findingRefFor(ssl.findingRef) };
  const until = async () => {
    const rows = rowsOf(await w.invoke("audit_security_configuration", zone));
    assert.ok(rows.every((one) => one.rule === ssl.rule.id || one.acceptedUntil === null));
    return rows.find((one) => one.rule === ssl.rule.id)?.acceptedUntil;
  };
  const later = "2026-12-31T00:00:00.000Z";
  w.setFindings([accept(ssl, later)]);
  assert.equal(await until(), later);
  const refused = await w.invoke("create_remediation_plan", input);
  assert.deepEqual([refused.error?.code, refused.error?.reason], ["conflict", "finding_not_open"]);
  // A decision that no longer counts is not shown.
  w.setFindings([{ ...accept(ssl, later), status: "open" }]);
  assert.equal(await until(), null);
  const [row] = rowsOf(await w.invoke("inspect_security_findings", zone));
  assert.deepEqual([row?.status, row?.acceptedUntil], ["open", null]);
  // Somebody accepted another value than the one that is there now.
  w.setFindings([accept({ ...ssl, actual: { ssl: "full" } }, later)]);
  assert.equal(await until(), null);
  w.setFindings([accept(ssl, "2026-12-01T11:00:00.000Z")]);
  assert.equal(await until(), null);
  assert.equal((await w.invoke("create_remediation_plan", input)).status, "ok");
});

test("a proposal says why there is none", async () => {
  const w = await world();
  const ssl = w.findings().find((one) => one.rule.id === "cf.tls.ssl_mode")!;
  const input = { ...zone, findingRef: findingRefFor(ssl.findingRef) };
  const reason = async (over: object = {}) => {
    const got = await w.invoke("create_remediation_plan", { ...input, ...over });
    // A refusal never says that everything was seen.
    assert.deepEqual([got.provenance.coverage.complete, gapsOf(got)], [false, ["result"]]);
    return got.error?.reason;
  };
  assert.equal(await reason({ scopeAlias: "second-zone" }), "no_such_finding");
  assert.equal(await reason(account), "no_such_finding");
  const day = 24 * 3_600_000;
  const START = Date.parse("2026-01-10T12:00:00.000Z");
  const old = { ...weak, times: { zone_settings: START - 2 * day } };
  for (const [spoil, why] of [
    [old, "evidence_old_or_missing"],
    [{ ...weak, states: { zone_settings: "failed" } }, "evidence_old_or_missing"],
    [{ states: { zone_settings: "partial" } }, "evidence_old_or_missing"],
    [{}, "finding_not_shown"],
    [{ rows: (rows) => set("zone_settings", "ssl", { value: "off" })(rows) }, "finding_changed"],
  ] as [Spoil, string][]) {
    const text = JSON.stringify(ours(snapshot(spoil))).replaceAll("2026-01-08T", "2026-11-29T");
    w.setEvidence(parseSnapshot(JSON.parse(text)));
    assert.equal(await reason(), why);
  }
  for (const tool of ["audit_security_configuration", "inspect_security_findings"]) {
    const { provenance } = await w.invoke(tool, { scopeAlias: "nowhere" });
    assert.deepEqual(
      [provenance.coverage.complete, provenance.coverage.missing],
      [false, ["result"]],
    );
  }
});

test("a report says how old the oldest reading of its own scope is", async () => {
  const START = Date.parse("2026-01-10T12:00:00.000Z");
  const w = await world({
    times: { zone_settings: START - 11 * 3_600_000, r2_buckets: START - 60_000 },
  });
  const from = async (tool: string, scope: object) =>
    (dataOf(await w.invoke(tool, scope)) as Report).observedFrom;
  for (const tool of ["audit_security_configuration", "inspect_security_findings"]) {
    assert.equal(await from(tool, zone), "2026-12-01T01:00:00.000Z");
    assert.equal(await from(tool, account), "2026-12-01T11:00:00.000Z");
  }
});

test("a proposal names its profile and quotes a name that is not ours", async () => {
  const w = await world({
    rows: (rows) => {
      set("dependencies", "shop-api", { package: "a", version: "3.0.1" })(rows);
      set("dependencies", "shop-api", { package: "a", version: "3.0.0" }, 1)(rows);
      set("advisories", "main", { package: "a" })(rows);
    },
  });
  const [finding] = w.findings();
  assert.equal(finding?.rule.id, "cf.deps.known_advisory");
  const input = { ...account, findingRef: findingRefFor(finding.findingRef) };
  const proposal = dataOf(await w.invoke("create_remediation_plan", input)) as Proposal;
  assert.equal(proposal.summary, 'Update "a" to a version outside the advisory.');
  assert.equal(proposal.profileDigest, profileDigest(profile));
  assert.equal(proposal.moreItems, 1);
});

test("a long report shows 100 findings and says that there are more", async () => {
  const count = 130;
  // How often the grant is read does not depend on the number of findings.
  const lookups = async (from: Awaited<ReturnType<typeof world>>, tool: string) => {
    const { grants } = from.identity;
    const real = grants.holdings.bind(grants);
    let calls = 0;
    grants.holdings = (...given) => {
      calls++;
      return real(...given);
    };
    await from.invoke(tool, zone);
    grants.holdings = real;
    return calls;
  };
  const w = await world({
    rows: (rows) => {
      set("dns_records", "www", { target: "elsewhere" })(rows);
      for (let i = 0; i < count; i++) {
        const own = { ...ref({ kind: "dns_record", alias: `extra-${i}` }), scopeAlias: "shop" };
        add("dns_records", own, { type: "TXT", proxied: false, target: "elsewhere" })(rows);
      }
    },
  });
  const got = await w.invoke("audit_security_configuration", zone);
  assert.equal(rowsOf(got).length, 100);
  assert.equal(got.provenance.coverage.items, count + 1);
  assert.deepEqual([got.status, ...gapsOf(got)], ["partial", "report/findings"]);
  const few = await world({
    rows: (rows) => set("dns_records", "www", { target: "elsewhere" })(rows),
  });
  for (const tool of ["audit_security_configuration", "inspect_security_findings"])
    assert.equal(await lookups(w, tool), await lookups(few, tool), tool);
});

test("the text of a stored finding is cleaned before it is shown", async () => {
  const w = await world();
  const ssl = w.findings().find((one) => one.rule.id === "cf.tls.ssl_mode")!;
  const secret = `Bearer ${"Ab3".repeat(14)}`;
  w.setFindings([{ ...ssl, why: `why ${secret}`, actual: { ssl: secret } }]);
  const got = await w.invoke("inspect_security_findings", zone);
  assert.doesNotMatch(JSON.stringify(got), /Ab3Ab3/);
  assert.ok(gapsOf(got).includes("finding/why") && gapsOf(got).includes("finding/values"));
  // Without a severity, all are listed.
  w.setFindings([{ ...ssl, severity: "low" }]);
  assert.equal(rowsOf(await w.invoke("inspect_security_findings", zone)).length, 1);
});

test("a finding of another project or environment does not count, and a broken store is a refusal", async () => {
  const w = await world();
  const own = w.findings();
  const before = rowsOf(await w.invoke("inspect_security_findings", zone)).length;
  const ssl = own.find((one) => one.rule.id === "cf.tls.ssl_mode")!;
  const input = { ...zone, findingRef: findingRefFor(ssl.findingRef) };
  for (const over of [{ projectKey: "beta" }, { environment: "production" }] as const) {
    // It is open, so that only its origin keeps it out.
    w.setFindings([{ ...ssl, ...over }]);
    const refused = await w.invoke("create_remediation_plan", input);
    assert.equal(refused.error?.reason, "no_such_finding");
  }
  w.setFindings(own);
  assert.ok(before > 0);
  Object.assign(w.store, {
    report: () => {
      throw new Error("the disk is gone");
    },
  });
  const got = await w.invoke("inspect_security_findings", zone);
  assert.deepEqual([got.data, got.error?.code], [null, "internal_error"]);
  assert.equal(got.provenance.operationId, "findings.inspect");
  assert.doesNotMatch(JSON.stringify(got), /disk/);
});

test("a refusal is labelled as the host is", async () => {
  const w = await world();
  for (const synthetic of [true, false]) {
    const http = { synthetic, send: () => Promise.reject(new Error("nothing is sent")) };
    const ports = connectorPorts({
      ...{ identity: w.identity, http, log: () => undefined, clock: w.world.clock },
      ...{ random: () => 1, findings: { store: w.store } },
    });
    const run = ports.adapterFor("audit_security_configuration")!;
    const context = w.world.context({ projectKey: "beta" });
    const signal = new AbortController().signal;
    const outcome = await run({ context, input: zone } as never, signal);
    assert.equal(outcome.data, null);
    assert.equal(outcome.provenance.evidenceClass, synthetic ? "synthetic" : "observed");
  }
});

test("without a store of findings the host offers no such tool", async () => {
  const { connector, world: identity } = await setUp({ allowedToolIds: FINDING_TOOL_IDS });
  assert.deepEqual(connector.tools(identity.context()), []);
});

test("the tools are closed and only read or propose", () => {
  const tools = withFindings(CATALOGUE).filter(({ id: own }) => FINDING_TOOL_IDS.includes(own));
  assert.equal(tools.length, 4);
  for (const tool of tools) {
    assert.deepEqual(schemaProblems(tool.inputSchema, "input"), []);
    assert.deepEqual(schemaProblems(tool.outputSchema, "output"), []);
    assert.ok(["READ", "PLAN"].includes(tool.risk));
  }
});
