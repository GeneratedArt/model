import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MANIFEST } from "../../../src/core/operations/index.ts";
import {
  accept,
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
  add,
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
import { scoreDetections } from "../../../src/qualification/bench/detection.ts";
import { CASES, DEPEND, DEVELOPMENT_CASES } from "./cases.ts";

const all = Object.values(CASES).flat();

describe("labelled configurations", () => {
  it("measures the public development cases separately", (t) => {
    const confirmed = (lines: readonly string[]) => [
      ...new Set(
        lines.flatMap((line) => {
          const [result, id] = line.split(" ");
          return result === "fail" && id !== undefined ? [id] : [];
        }),
      ),
    ];
    const expected = DEVELOPMENT_CASES.map(({ id, expect }) => ({ id, rules: confirmed(expect) }));
    const actual = DEVELOPMENT_CASES.map(({ id, spoil }) => ({
      id,
      rules: confirmed(lines(report(spoil))),
    }));
    const { recall, falsePositives } = scoreDetections(expected, actual);
    assert.deepEqual(
      [recall.missing, recall.numerator, falsePositives.numerator],
      [0, recall.denominator, 0],
    );
    t.diagnostic(
      `synthetic development only: ${String(all.length)} cases, ${String(recall.numerator)} confirmed weaknesses`,
    );
  });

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
    const skipped = got.coverage.filter((c) => c.scopeAlias === "shop");
    assert.equal(skipped.length, RULES.rules.filter((r) => r.scope === "zone").length);
    assert.ok(skipped.every((c) => c.state === "none"));
    // One that the profile does not name at all is no better known.
    const stranger = report({}, parseProfile({ ...PROFILE, zones: [] }));
    assert.deepEqual(
      stranger.coverage.filter((c) => c.scopeAlias === "shop"),
      skipped,
    );
    const unread = report({ without: Object.keys(SECTIONS) as SectionKind[] }, profile);
    assert.equal(unread.coverage.filter((c) => c.scopeAlias === "shop").length, skipped.length);
    const nothing = report(
      { without: Object.keys(SECTIONS) as SectionKind[] },
      parseProfile({ ...PROFILE, zones: [], accounts: [] }),
    );
    assert.equal(nothing.coverage.length, RULES.rules.length);
    assert.ok(nothing.coverage.every((c) => c.scopeAlias === null && c.state === "none"));
  });

  it("grade an advisory by its word, however it is written", () => {
    const grade = (severity: unknown) =>
      report({
        rows: add("advisories", ref("account", "main", "main"), {
          ...{ advisory: "ADV-9", package: "router-lib", versions: ["4.1.0"], severity },
        }),
      }).findings.map((f) => f.severity);
    assert.deepEqual(grade("CRITICAL"), ["critical"]);
    assert.deepEqual(grade("moderate"), ["medium"]);
    assert.deepEqual(grade("Low"), ["low"]);
    assert.deepEqual(grade("odd"), ["high"]);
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
    actual: { ssl: "full" },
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
      ...[{}, { ssl: { any: true } }, { ssl: "x".repeat(121) }].map((actual) => {
        const bad_ = { ...exception, actual: actual as typeof exception.actual };
        return [{ exceptions: [bad_] }, /not the values/] as [Partial<SecurityProfile>, RegExp];
      }),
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
    // Of two that say the same, the one that lasts longer counts.
    const later = { ...exception, expiresAt: iso(START + 2 * HOUR) };
    for (const exceptions of [
      [exception, later],
      [later, exception],
    ]) {
      const profile = change({ exceptions })();
      const [finding] = applyExceptions(advance([], report(spoil, profile)), profile, START);
      assert.equal(finding?.disposition?.expiresAt, later.expiresAt);
    }
    assert.deepEqual(run({}, START + HOUR), ["open"]);
    assert.deepEqual(run({}, START - 2 * HOUR), ["open"], "not yet");
    assert.deepEqual(run({ condition: "another" }), ["open"]);
    assert.deepEqual(run({ resource: ref("zone_setting", "other") }), ["open"]);
    assert.deepEqual(run({ ruleId: "cf.tls.min_version" }), ["open"]);
    assert.deepEqual(run({ actual: { ssl: "off" } }), ["open"], "another value");
  });

  const accepted = change({ exceptions: [exception] });
  const at = (value: string, profile: SecurityProfile, minutes: number) => {
    const now = START + minutes * 60_000;
    return report({ rows: set("zone_settings", "ssl", { value }), at: now - 1 }, profile, now);
  };

  it("does not accept a worse value with the same exception", () => {
    const profile = accepted();
    const before = applyExceptions(advance([], at("full", profile, 0)), profile, START);
    assert.deepEqual(
      before.map((f) => f.status),
      ["accepted"],
    );
    const [worse] = applyExceptions(advance(before, at("off", profile, 5)), profile, START + 1e6);
    assert.deepEqual([worse?.status, worse?.disposition], ["open", null]);
    assert.equal(worse?.events.at(-1)?.kind, "changed");
  });

  it("ends an exception that was withdrawn, and follows one that changed", () => {
    const profile = accepted();
    const run = (over: object | null, findings = [...advance([], at("full", profile, 0))]) => {
      const next = change({ exceptions: over === null ? [] : [{ ...exception, ...over }] })();
      return applyExceptions(applyExceptions(findings, profile, START), next, START + 1);
    };
    const kinds = (findings: ReturnType<typeof run>) =>
      findings.map((f) => [f.status, ...f.events.map((e) => e.kind)]);
    assert.deepEqual(kinds(run(null)), [["open", "opened", "accepted", "withdrawn"]]);
    assert.deepEqual(kinds(run({})), [["accepted", "opened", "accepted"]]);
    const sooner = run({ expiresAt: iso(START + HOUR / 2) });
    assert.deepEqual(kinds(sooner), [["accepted", "opened", "accepted", "withdrawn", "accepted"]]);
    assert.equal(sooner[0]?.disposition?.expiresAt, iso(START + HOUR / 2));
    // What a person decided about the finding itself does not depend on the profile.
    const [open] = advance([], at("full", profile, 0));
    assert.ok(open);
    const { owner: by, reason, evidenceRef, expiresAt } = exception;
    const own = accept(open, {
      ...{ decision: "accepted_risk", source: "person", by, reason },
      ...{ evidenceRef, expiresAt, decidedAt: iso(START) },
    });
    assert.deepEqual(applyExceptions([own], change({})(), START + 1), [own]);
  });

  it("needs an exception for each item that breaks the rule", () => {
    const resource = ref("ruleset", "extra");
    const skip = (ruleset: string) =>
      add("waf_rules", resource, {
        ...{ phase: "http_request_firewall_custom", ruleset, action: "skip", enabled: true },
      });
    const spoil: Spoil = {
      rows: (rows) => {
        for (const name of ["first", "second"]) skip(name)(rows);
      },
    };
    const allow = (ruleset: string, hours: number) => ({
      ...{ ...exception, ruleId: "cf.waf.unapproved_skip", resource, condition: "unapproved_skip" },
      ...{ actual: { ruleset, phase: "http_request_firewall_custom", action: "skip" } },
      expiresAt: iso(START + hours * HOUR),
    });
    const run = (...exceptions: ReturnType<typeof allow>[]) => {
      const profile = change({ exceptions })();
      const [finding, ...rest] = applyExceptions(
        advance([], report(spoil, profile)),
        profile,
        START,
      );
      assert.ok(finding && rest.length === 0);
      return finding;
    };
    assert.equal(run(allow("first", 1)).status, "open");
    assert.equal(run(allow("second", 1)).status, "open");
    assert.equal(run(allow("first", 1)).others.length, 1);
    // Two items that look the same are still two.
    const pair: Spoil = {
      rows: (rows) => {
        for (let i = 0; i < 2; i++) skip("first")(rows);
      },
    };
    const twice = (...exceptions: ReturnType<typeof allow>[]) => {
      const profile = change({ exceptions })();
      const findings = advance([], report(pair, profile));
      return applyExceptions(findings, profile, START).map((f) => f.status);
    };
    assert.deepEqual(twice(allow("first", 1)), ["open"]);
    assert.deepEqual(twice(allow("first", 1), allow("first", 2)), ["accepted"]);
    const both = run(allow("first", 5), allow("second", 2));
    assert.deepEqual(
      [both.status, both.disposition?.expiresAt],
      ["accepted", iso(START + 2 * HOUR)],
    );
  });
});
