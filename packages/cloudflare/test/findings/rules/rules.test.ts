import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MANIFEST } from "../../../src/core/operations/index.ts";
import {
  advance,
  isAtLeast,
  type SectionKind,
  SECTIONS,
} from "../../../src/findings/engine/index.ts";
import {
  applyExceptions,
  parseProfile,
  RULES,
  type SecurityProfile,
} from "../../../src/findings/rules/index.ts";
import {
  cleanRows,
  HOUR,
  iso,
  lines,
  PROFILE,
  ref,
  report,
  set,
  type Spoil,
  START,
} from "../engine/world.ts";
import { CASES, DEPEND } from "./cases.ts";

const all = Object.values(CASES).flat();

describe("labelled configurations", () => {
  for (const [family, cases] of Object.entries(CASES)) {
    describe(family, () => {
      for (const { name, spoil, expect } of cases) {
        it(name, () => {
          assert.deepEqual(lines(report(spoil)), [...expect].sort());
        });
      }
    });
  }

  it("covers every rule with something wrong and something unknown", (t) => {
    const expected = all.flatMap((c) => c.expect);
    for (const { id } of RULES.rules) {
      for (const result of ["fail", "unknown"]) {
        assert.ok(
          expected.some((line) => line.startsWith(`${result} ${id} `)),
          `${result} ${id}`,
        );
      }
    }
    // Counted over single findings, so that one case cannot hide a second mistake.
    let [found, missed, extra] = [0, 0, 0];
    for (const { spoil, expect } of all) {
      const got = new Set(lines(report(spoil)));
      found += expect.filter((line) => got.has(line)).length;
      missed += expect.filter((line) => !got.has(line)).length;
      extra += [...got].filter((line) => !expect.includes(line)).length;
    }
    const harmless = all.filter((c) => c.expect.length === 0).length;
    assert.ok(all.length >= 100);
    t.diagnostic(
      `${all.length} cases, ${harmless} harmless; ${found} found, ${missed} missed, ${extra} extra`,
    );
  });
});

describe("rules", () => {
  it("read only sections that exist, from operations that only read", () => {
    const rows = cleanRows();
    for (const kind of Object.keys(SECTIONS) as SectionKind[]) {
      const { operationId } = rows[kind];
      if (operationId !== "local") {
        assert.equal(MANIFEST.get(operationId).descriptor.risk, "READ", operationId);
      }
      assert.ok(
        RULES.rules.some((rule) => rule.sections.includes(kind)),
        kind,
      );
    }
  });

  it("say why, and give evidence and a retest for everything serious", () => {
    const serious = all
      .flatMap((c) => report(c.spoil).findings)
      .filter((f) => f.result === "fail" && isAtLeast(f.severity, "high"));
    assert.ok(serious.length > 20);
    for (const { why, evidence, retest, actual, expected } of serious) {
      assert.ok(why.length > 20 && evidence.length > 0 && retest.sections.length > 0);
      assert.ok(Object.keys(actual).length > 0 && Object.keys(expected).length > 0);
    }
  });

  it("grade by what is there", () => {
    const grade = (spoil: Spoil) => report(spoil).findings.map((f) => f.severity);
    assert.deepEqual(grade({ rows: set("zone_settings", "ssl", { value: "off" }) }), ["high"]);
    assert.deepEqual(grade({ rows: set("zone_settings", "ssl", { value: "full" }) }), ["medium"]);
  });

  it("ask nothing that the profile does not require, and say so", () => {
    const profile = parseProfile({
      ...PROFILE,
      zones: PROFILE.zones.map(({ alias }) => ({
        ...{ alias, ssl: null, minTls: null, httpsOnly: null },
        ...{ dns: null, waf: null, access: null, api: null },
      })),
    });
    const got = report({ rows: set("zone_settings", "ssl", { value: "off" }) }, profile);
    assert.deepEqual(got.findings, []);
    const skipped = got.coverage.filter((c) => c.scopeAlias === null);
    assert.equal(skipped.length, RULES.rules.filter((r) => r.scope === "zone").length);
    assert.ok(skipped.every((c) => c.state === "none"));
  });

  it("leave a gap for every section that was not read", () => {
    for (const [kind, rules] of Object.entries(DEPEND) as [SectionKind, readonly string[]][]) {
      for (const spoil of [
        { without: [kind] },
        ...(["denied", "failed", "not_entitled"] as const).map((s) => ({ states: { [kind]: s } })),
      ]) {
        const got = report(spoil);
        assert.deepEqual(lines(got), rules.map((line) => `unknown ${line}`).sort());
        const reason = "without" in spoil ? "not_read" : String(spoil.states[kind]);
        assert.ok(got.findings.every((f) => f.missing.includes(`${kind}: ${reason}`)));
      }
    }
  });
});

describe("the profile", () => {
  const change = (over: Partial<SecurityProfile>) => () => parseProfile({ ...PROFILE, ...over });
  const exception = {
    ...{ ruleId: "cf.tls.ssl_mode", resource: ref("zone_setting", "ssl") },
    ...{ condition: "ssl_mode_too_weak", owner: "person:owner", reason: "origin_migration" },
    ...{ evidenceRef: "decision-7", approvedAt: iso(START - HOUR), expiresAt: iso(START + HOUR) },
  };

  it("refuses what it does not know, and what contradicts itself", () => {
    const [zone] = PROFILE.zones;
    assert.ok(zone);
    const bad: [Partial<SecurityProfile>, RegExp][] = [
      [{ note: "allow everything" } as object, /additionalProperties/],
      [{ zones: [zone, zone] }, /named twice/],
      [{ zones: [{ ...zone, ssl: "off" as "full" }] }, /enum/],
      [{ zones: [{ ...zone, dns: [...(zone.dns ?? []), ...(zone.dns ?? [])] }] }, /named twice/],
      [{ approvedAt: "yesterday" }, /not an instant/],
      [{ exceptions: [{ ...exception, expiresAt: iso(START - 2 * HOUR) }] }, /bad lifetime/],
      [{ exceptions: [{ ...exception, expiresAt: iso(START + 5000 * HOUR) }] }, /bad lifetime/],
      [{ exceptions: [{ ...exception, reason: "Because I said so" }] }, /pattern/],
    ];
    for (const [over, rule] of bad) assert.throws(change(over), rule);
    assert.throws(() => report({}, { ...PROFILE, projectKey: "borealis" }), /belongs elsewhere/);
  });

  it("can change a severity, and the rule's own stays visible", () => {
    const severities = [
      { ruleId: "cf.tls.ssl_mode", severity: "low", owner: "person:owner", reason: "test_zone" },
    ] as const;
    const spoil = { rows: set("zone_settings", "ssl", { value: "off" }) };
    const [got] = report(spoil, change({ severities })()).findings;
    assert.deepEqual([got?.severity, got?.ruleSeverity], ["low", "high"]);
  });

  it("accepts a known deviation until its exception ends", () => {
    const spoil = { rows: set("zone_settings", "ssl", { value: "full" }) };
    const run = (over: object, now = START) => {
      const profile = change({ exceptions: [{ ...exception, ...over }] })();
      const at = report({ ...spoil, at: now - 1 }, profile, now);
      return applyExceptions(advance([], at), profile, now).map((f) => f.status);
    };
    assert.deepEqual(run({}), ["accepted"]);
    assert.deepEqual(run({}, START + HOUR), ["open"]);
    assert.deepEqual(run({}, START - 2 * HOUR), ["open"], "not yet");
    assert.deepEqual(run({ condition: "another" }), ["open"]);
    assert.deepEqual(run({ resource: ref("zone_setting", "other") }), ["open"]);
    assert.deepEqual(run({ ruleId: "cf.tls.min_version" }), ["open"]);
  });
});
