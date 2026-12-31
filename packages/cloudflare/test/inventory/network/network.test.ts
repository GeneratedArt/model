import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  inspectAccessPolicies,
  inspectApiSecurity,
  inspectDnsRecord,
  inspectTlsConfiguration,
  inspectWafRules,
  inspectZeroTrust,
  listDnsRecords,
  NETWORK_OPERATIONS,
  normalizeEndpoint,
} from "@generatedart/cloudflare/inventory/network";
import { adapterContract, CANARY, check, run } from "../graph/contract.ts";
import {
  ACCOUNT,
  baseRows,
  pages,
  row,
  single,
  type TestHost,
  testHost,
  ZONE,
} from "../graph/support.ts";

const A = `/accounts/${ACCOUNT}`;
const Z = `/zones/${ZONE}`;
const id = (n: number) => `ffff${String(n).padStart(28, "0")}`;
const SETTINGS: Record<string, unknown> = {
  ssl: "strict",
  min_tls_version: "1.2",
  tls_1_3: "on",
  always_use_https: "on",
  automatic_https_rewrites: "off",
  opportunistic_encryption: "on",
  security_header: { strict_transport_security: { enabled: true, max_age: 300 } },
};
const record = (n: number, over: object = {}) => ({
  id: id(n),
  name: "api.example.test",
  type: "CNAME",
  content: `${CANARY}.origin.test`,
  comment: CANARY,
  tags: [CANARY],
  proxied: true,
  ttl: 1,
  modified_on: "2026-01-01T00:00:00Z",
  ...over,
});

const make = (): TestHost => {
  const h = testHost(NETWORK_OPERATIONS, [
    ...baseRows(),
    row("dns_record", "api-host", id(1), { scope: "site-zone" }),
    row("dns_record", "mail-policy", id(2), { scope: "site-zone" }),
    row("access_app", "admin", id(3)),
    ...Object.keys(SETTINGS).map((name) =>
      row("zone_setting", `site-${name}`, name, { scope: "site-zone" }),
    ),
    row("ruleset", "custom", id(21), { scope: "site-zone" }),
    row("ruleset", "limits", id(22), { scope: "site-zone" }),
    row("ruleset", "managed", id(30)),
    row("gateway_rule", "block-malware", id(4)),
  ]);
  const { answers } = h.client;
  const records = [
    record(1),
    record(90, { name: "private.example.test" }),
    record(2, { type: "TXT", name: "_dmarc.example.test", content: CANARY, proxied: false }),
  ];
  answers.set(`${Z}/dns_records`, pages(records, 1));
  answers.set(`${Z}/dns_records/${id(1)}`, single(records[0]));
  for (const [name, value] of Object.entries(SETTINGS)) {
    answers.set(`${Z}/settings/${name}`, single({ id: name, value, editable: true }));
  }
  answers.set(
    `${Z}/rulesets`,
    pages(
      [
        { id: id(20), kind: "managed", phase: "http_request_firewall_managed", name: CANARY },
        { id: id(21), kind: "zone", phase: "http_request_firewall_custom", version: "7" },
        { id: id(22), kind: "zone", phase: "http_ratelimit", version: "1" },
        { id: id(23), kind: "zone", phase: "http_request_transform", version: "1" },
      ],
      2,
    ),
  );
  answers.set(
    `${Z}/rulesets/${id(21)}`,
    single({
      id: id(21),
      rules: [
        { action: "block", expression: `ip.src eq ${CANARY}`, description: CANARY },
        { action: "block", enabled: false, expression: CANARY },
        { action: "skip", enabled: true },
        { action: "brand_new" },
      ],
    }),
  );
  answers.set(`${Z}/rulesets/${id(22)}`, single({ id: id(22) }));
  answers.set(
    `${A}/rulesets`,
    single([
      {
        id: id(30),
        kind: "root",
        phase: "http_request_firewall_managed",
        version: "3",
        description: CANARY,
      },
    ]),
  );
  answers.set(`${A}/rulesets/${id(30)}`, single({ id: id(30), rules: [{ action: "execute" }] }));
  answers.set(
    `${A}/access/apps`,
    single([
      { id: id(80), type: "self_hosted", domain: CANARY },
      { id: id(3), type: "self_hosted", domain: CANARY, aud: CANARY, name: CANARY },
    ]),
  );
  answers.set(
    `${A}/access/apps/${id(3)}/policies`,
    single([
      {
        id: id(40),
        name: CANARY,
        decision: "allow",
        include: [{ email: { email: `${CANARY}@example.test` } }, { group: { id: CANARY } }],
        require: [{ geo: { country_code: "CH" } }],
        exclude: [{ [CANARY]: { a: 1 } }],
      },
      { id: id(41), decision: "bypass", include: [{ everyone: {} }] },
    ]),
  );
  answers.set(
    `${Z}/api_gateway/configuration`,
    single({ auth_id_characteristics: [{ type: "header", name: CANARY }] }),
  );
  answers.set(
    `${Z}/api_gateway/operations`,
    single([
      {
        operation_id: id(50),
        method: "GET",
        host: "api.example.test",
        endpoint: "/v1//works/{var1}",
      },
      { operation_id: id(51), method: "GET", host: "api.example.test", endpoint: "/v1/../admin" },
    ]),
  );
  answers.set(
    `${A}/gateway/rules`,
    single([
      { id: id(70), name: CANARY, action: "allow", enabled: true, traffic: CANARY },
      {
        id: id(4),
        name: CANARY,
        action: "block",
        enabled: true,
        filters: ["dns"],
        precedence: 10,
        traffic: CANARY,
        identity: CANARY,
        device_posture: "",
      },
    ]),
  );
  return h;
};

describe("DNS, TLS, WAF, Access, API Shield and Zero Trust", () => {
  const zone = { zoneAlias: "site-zone" };
  const foreign = { zoneAlias: "other" };
  adapterContract(make, [
    { tool: listDnsRecords, input: zone, foreign },
    { tool: inspectDnsRecord, input: { recordAlias: "api-host" }, foreign: { recordAlias: "x" } },
    { tool: inspectTlsConfiguration, input: zone, foreign },
    { tool: inspectWafRules, input: zone, foreign },
    {
      tool: inspectAccessPolicies,
      input: { applicationAlias: "admin" },
      foreign: { applicationAlias: "x" },
    },
    { tool: inspectApiSecurity, input: zone, foreign },
    { tool: inspectZeroTrust, input: { accountAlias: "main" }, foreign: { accountAlias: "x" } },
  ]);

  it("lists granted records across pages, without content or hidden siblings", async () => {
    const o = await check(listDnsRecords, make(), zone);
    assert.equal(o.status, "ok");
    assert.deepEqual(
      o.data.map((r) => [r.ref.alias, r.type]),
      [
        ["api-host", "CNAME"],
        ["mail-policy", "TXT"],
      ],
    );
    assert.ok(!JSON.stringify(o).includes("private.example"));
  });

  it("does not pass a malformed record off as a good one", async () => {
    for (const over of [
      { name: "bad name" },
      { name: 1 },
      { content: "" },
      { ttl: -1 },
      { proxied: "yes" },
    ]) {
      const h = make();
      h.client.answers.set(`${Z}/dns_records/${id(1)}`, single(record(1, over)));
      const o = await run(inspectDnsRecord, h, { recordAlias: "api-host" });
      assert.equal(o.error?.code, "malformed_response", JSON.stringify(over));
    }
  });

  it("asks for no setting that is not granted", async () => {
    const h = make();
    h.directory.rows = h.directory.rows.filter((r) => r.id !== "ssl");
    const o = await check(inspectTlsConfiguration, h, { zoneAlias: "site-zone" });
    assert.ok(o.provenance.coverage.missing.includes("setting ssl: policy_denied"));
    assert.equal(h.client.sent.length, Object.keys(SETTINGS).length - 1);
  });

  it("reads the listed TLS settings and names each one it could not", async () => {
    const o = await check(inspectTlsConfiguration, make(), zone);
    assert.equal(o.status, "ok");
    assert.deepEqual(Object.fromEntries(o.data.settings.map((s) => [s.setting, s.value])), {
      ...SETTINGS,
      security_header: "on",
    });
    const h = make();
    h.client.answers.delete(`${Z}/settings/ssl`);
    h.client.answers.set(`${Z}/settings/tls_1_3`, [{ error: "not_entitled" }]);
    h.client.answers.set(
      `${Z}/settings/min_tls_version`,
      single({ id: "min_tls_version", value: "9" }),
    );
    const some = await check(inspectTlsConfiguration, h, zone);
    assert.equal(some.status, "partial");
    assert.deepEqual(some.provenance.coverage.missing, [
      "setting ssl: not_found",
      "setting tls_1_3: not_entitled",
    ]);
    assert.equal(some.data.settings.find((s) => s.setting === "min_tls_version")?.value, "unknown");
  });

  it("tells rules, an empty phase, an absent phase and an unread one apart", async () => {
    const o = await check(inspectWafRules, make(), zone);
    assert.equal(o.status, "ok");
    assert.deepEqual(
      o.data.phases.map((p) => [p.scope, p.phase, p.state, p.version]),
      [
        ["zone", "http_request_firewall_custom", "rules", "7"],
        ["zone", "http_request_firewall_managed", "absent", null],
        ["zone", "http_ratelimit", "empty", "1"],
        ["account", "http_request_firewall_custom", "absent", null],
        ["account", "http_request_firewall_managed", "rules", "3"],
        ["account", "http_ratelimit", "absent", null],
      ],
    );
    assert.deepEqual(o.data.phases[0]?.rules, [
      { action: "block", enabled: 1, disabled: 1 },
      { action: "skip", enabled: 1, disabled: 0 },
      { action: "unknown", enabled: 1, disabled: 0 },
    ]);
    const h = make();
    h.client.answers.set(`${A}/rulesets`, [{ error: "forbidden" }]);
    h.client.answers.set(`${Z}/rulesets/${id(21)}`, [{ error: "forbidden" }]);
    const some = await check(inspectWafRules, h, zone);
    assert.equal(some.status, "partial");
    assert.deepEqual(some.provenance.coverage.missing, [
      "rules of zone http_request_firewall_custom: forbidden",
      "account rulesets: forbidden",
    ]);
    assert.equal(some.data.phases[0]?.state, "unknown");
    assert.ok(some.data.phases.every((p) => p.scope === "zone"));
  });

  it("does not call a phase absent or empty without having read it", async () => {
    const h = make();
    h.client.answers.set(`${A}/rulesets`, [{ result: [], cut: true }]);
    h.directory.rows = h.directory.rows.filter((r) => r.ref.alias !== "custom");
    const o = await check(inspectWafRules, h, zone);
    assert.equal(o.data?.phases.length, 3);
    assert.equal(o.data.phases[0]?.state, "unknown");
    assert.deepEqual(o.provenance.coverage.missing, [
      "rules of zone http_request_firewall_custom: policy_denied",
      "rulesets.account.list: incomplete",
      "account rulesets: provider_unavailable",
    ]);
  });

  it("does not call a phase absent when the list has no end", async () => {
    const h = make();
    h.client.answers.set(
      `${Z}/rulesets`,
      pages(
        Array.from({ length: 12 }, () => ({ kind: "managed" })),
        1,
      ),
    );
    const o = await check(inspectWafRules, h, zone);
    assert.ok(o.data?.phases.every((p) => p.scope === "account"));
    assert.ok(o.provenance.coverage.missing.includes("zone rulesets: provider_unavailable"));
  });

  it("refuses an answer about another setting, another ruleset, or two entry points", async () => {
    const h = make();
    h.client.answers.set(`${Z}/settings/ssl`, single({ id: "tls_1_3", value: "off" }));
    const tls = await check(inspectTlsConfiguration, h, zone);
    assert.deepEqual(tls.provenance.coverage.missing, ["setting ssl: malformed_response"]);
    h.client.answers.set(`${Z}/rulesets/${id(21)}`, single({ id: id(99), rules: [] }));
    const waf = await check(inspectWafRules, h, zone);
    assert.equal(waf.data?.phases[0]?.state, "unknown");
    const entry = { kind: "zone", phase: "http_ratelimit" };
    h.client.answers.set(
      `${Z}/rulesets`,
      single([
        { ...entry, id: id(22) },
        { ...entry, id: id(24) },
      ]),
    );
    const two = await check(inspectWafRules, h, zone);
    assert.ok(two.provenance.coverage.missing.includes("zone rulesets: malformed_response"));
  });

  it("shows kinds of condition and never who they name", async () => {
    const o = await check(inspectAccessPolicies, make(), { applicationAlias: "admin" });
    assert.deepEqual(o.data?.policies, [
      { decision: "allow", include: ["email", "group"], exclude: ["unknown"], require: ["geo"] },
      { decision: "bypass", include: ["everyone"], exclude: [], require: [] },
    ]);
    assert.equal(o.data.type, "self_hosted");
    const h = make();
    h.client.answers.set(`${A}/access/apps`, [{ error: "forbidden" }]);
    const some = await check(inspectAccessPolicies, h, { applicationAlias: "admin" });
    assert.deepEqual([some.status, some.data?.type], ["partial", "unknown"]);
  });

  it("gives each API path one spelling and refuses unclear ones", async () => {
    const o = await check(inspectApiSecurity, make(), zone);
    assert.deepEqual(
      o.data?.endpoints?.map((e) => e.path),
      ["/v1/works/{id}"],
    );
    assert.deepEqual(o.data.sessionIdentifiers, ["header"]);
    assert.deepEqual(o.provenance.coverage.missing, ["endpoint: malformed_response"]);
    assert.equal(normalizeEndpoint("/a//b/{var2}/"), "/a/b/{id}");
    assert.equal(normalizeEndpoint(`/u/${id(1)}/12345`), "/u/{id}/{id}");
    assert.equal(normalizeEndpoint("/"), "/");
    for (const bad of ["a/b", "/a/../b", "/a/./b", "/a%2Fb", "/a?x=1", "/a b", "/a\\b", 7, "/é"]) {
      assert.throws(() => normalizeEndpoint(bad), /malformed_response/);
    }
  });

  it("reports a denied Gateway as denied, and rules without their conditions", async () => {
    const h = make();
    const o = await check(inspectZeroTrust, h, { accountAlias: "main" });
    assert.deepEqual(
      o.data?.map((r) => [r.ref.alias, r.action, r.hasTraffic, r.hasIdentity, r.hasDevicePosture]),
      [["block-malware", "block", true, true, false]],
    );
    h.client.answers.set(`${A}/gateway/rules`, [{ error: "forbidden" }]);
    const denied = await check(inspectZeroTrust, h, { accountAlias: "main" });
    assert.deepEqual([denied.status, denied.data], ["denied", null]);
  });
});

it("rejects a matching DNS record ID with the wrong provider zone", async () => {
  const h = make();
  const foreign = record(1, { zone_id: id(99) });
  h.client.answers.set(`${Z}/dns_records/${id(1)}`, single(foreign));
  const detail = await run(inspectDnsRecord, h, { recordAlias: "api-host" });
  assert.equal(detail.error?.code, "malformed_response");
  h.client.answers.set(`${Z}/dns_records`, single([foreign, record(2)]));
  const listed = await run(listDnsRecords, h, { zoneAlias: "site-zone" });
  assert.equal(listed.status, "partial");
  assert.deepEqual(
    listed.data.map(({ ref }) => ref.alias),
    ["mail-policy"],
  );
  assert.ok(!JSON.stringify(listed).includes(id(99)));
});
