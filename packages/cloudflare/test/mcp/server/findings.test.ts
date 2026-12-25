import assert from "node:assert/strict";
import { test } from "node:test";
import { PlanJournal } from "../../../src/change/planner/index.ts";
import { networkKinds } from "../../../src/change/network/index.ts";
import type { Outcome } from "../../../src/core/contracts/index.ts";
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
import { CATALOGUE, schemaProblems } from "../../../src/mcp/registry/index.ts";
import {
  CHANGE_TOOL_IDS,
  FINDING_TOOL_IDS,
  findingRefFor,
  type FindingsSource,
  withFindings,
} from "../../../src/mcp/server/index.ts";
import { PROFILE, set, snapshot, type Spoil } from "../../findings/engine/world.ts";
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
      .replaceAll("2026-01-10T", "2026-12-01T"),
  );
const profile = parseProfile(ours(PROFILE));

interface Row {
  findingRef: string;
  rule: string;
  resourceAlias: string;
  scopeAlias: string;
  severity: string;
  status?: string;
  acceptedUntil?: string | null;
  moreItems: number;
  result?: string;
  actual: { name: string; value: string }[];
}
interface Report {
  snapshotDigest: string;
  profileDigest: string;
  ruleSetVersion: string;
  findings: Row[];
  coverage: { rule: string; scopeAlias: string; state: string; missing: string[] }[];
}
interface Proposal {
  by: string;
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
  const at = Date.parse("2026-12-01T12:00:00.000Z");
  let findings: readonly Finding[] = advance([], evaluate(evidence, profile, RULES, at));
  const store: FindingsSource = {
    snapshot: (_, digest) => kept.get(digest) ?? null,
    profile: (_, digest) => profiles.get(digest) ?? null,
    findings: () => findings,
    current: () =>
      isEmpty ? null : { snapshot: snapshotDigest(evidence), profile: profileDigest(profile) },
  };
  const record = ref({ kind: "dns_record", alias: "www", scopeAlias: "main-zone" });
  const kinds = networkKinds({
    ...{ salt: "s".repeat(32), routes: [], domains: [], audiences: [], wafRules: [] },
    records: [{ ref: record, label: "www", type: "CNAME" }],
    targets: [{ alias: "web-origin", type: "CNAME", value: "origin.example.test" }],
  });
  const host = await setUp({ ...WANTED, ...over }, [], {
    permissions: ["DNS Read", "Zone Read", "Workers Routes Read"],
    findings: { store },
    changes: { kinds, journal: new PlanJournal(":memory:") },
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
  // No zone, so one of the two scopes is out of sight.
  const w = await world(weak, { zoneAliases: [], resourceAliases: ["api-dev"] });
  const refused = await w.invoke("inspect_security_findings", zone);
  assert.deepEqual([refused.data, refused.error?.code], [null, "policy_denied"]);
  const got = await w.invoke("audit_security_configuration", account);
  assert.equal(got.status, "partial");
  assert.deepEqual(got.provenance.coverage.missing, ["resources_outside_the_grant"]);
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
  assert.equal(await code(), "not_found");
  assert.equal(
    (await w.invoke("create_remediation_plan", { ...zone, findingRef: "plan_AAAAAAAA" })).error
      ?.code,
    "invalid_request",
  );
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
