import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type ChangeKind, ChangePlanner, PlanJournal } from "../../../src/change/planner/index.ts";
import type { Context } from "../../../src/core/contracts/index.ts";
import {
  advance,
  evaluate,
  itemRefOf,
  type Finding,
  ruleSet,
  type SecuritySnapshot,
} from "../../../src/findings/engine/index.ts";
import * as remediation from "../../../src/findings/remediation/index.ts";
import {
  dispose,
  draftIssue,
  type People,
  type Proposal,
  propose,
  verify,
} from "../../../src/findings/remediation/index.ts";
import { parseProfile, RULES, type SecurityProfile } from "../../../src/findings/rules/index.ts";
import {
  add,
  context,
  drop,
  HOUR,
  iso,
  PROFILE,
  ref,
  set,
  snapshot,
  type Spoil,
  START,
} from "../engine/world.ts";
import { CASES } from "../rules/cases.ts";

const KINDS = new Set(["zone.setting", "dns.record", "r2.public_access"]);
const evidence = (
  spoil: Spoil = {},
  now = START,
  profile: SecurityProfile = PROFILE,
  rules = RULES,
) => ({ snapshot: snapshot({ at: now - 1, ...spoil }), profile, rules, now });
const found = (spoil: Spoil) => {
  const { snapshot: s, profile, rules, now } = evidence(spoil);
  return advance([], evaluate(s, profile, rules, now));
};
const only = <T>(items: readonly T[]): T => {
  assert.equal(items.length, 1);
  return items[0] as T;
};
const weak: Spoil = { rows: set("zone_settings", "ssl", { value: "off" }) };
const prepare = (spoil: Spoil) => {
  const finding = only(found(spoil));
  const proposal = propose(context(), finding, evidence(spoil), KINDS);
  return { finding, proposal, before: evidence(spoil).snapshot };
};
const checker = (over: Partial<Context> = {}) =>
  context({ principalId: "person:checker", deadline: iso(START + 99 * HOUR), ...over });
const change = { by: "person:operator", at: iso(START + HOUR), removed: false };
const LATER = START + 2 * HOUR;

/** Proposes, "changes" and checks. `after` is what the provider then shows. */
function retest(
  after: Spoil,
  over: {
    spoil?: Spoil;
    who?: Context;
    change?: { by: string; at: string; removed: boolean };
    now?: number;
    profile?: SecurityProfile;
    rules?: typeof RULES;
    before?: SecuritySnapshot;
    proposal?: (proposal: Proposal) => Proposal;
    finding?: (finding: Finding) => Finding;
  } = {},
) {
  const { finding, proposal, before } = prepare(over.spoil ?? weak);
  const { now = LATER, profile = PROFILE, rules = RULES } = over;
  return verify(
    over.who ?? checker(),
    over.finding?.(finding) ?? finding,
    over.proposal?.(proposal) ?? proposal,
    over.change ?? change,
    over.before ?? before,
    evidence(after, now, profile, rules),
  );
}

describe("a proposal", () => {
  const failing = Object.values(CASES)
    .flat()
    .filter((c) => c.expect.some((line) => line.startsWith("fail")));

  it("exists for every failure in the labelled cases, with target, rollback and retest", (t) => {
    const by: Record<string, number> = {};
    for (const { name, spoil } of failing) {
      for (const finding of found(spoil).filter((f) => f.status === "open")) {
        const got = propose(context(), finding, evidence(spoil), KINDS);
        by[got.by] = (by[got.by] ?? 0) + 1;
        assert.notEqual(got.by, "none", `${name}: ${finding.rule.id} ${finding.condition}`);
        assert.deepEqual(got.target, finding.resource);
        assert.ok(got.steps.length > 0 && got.affects.length > 0 && got.rollback.length > 0);
        assert.ok(got.retest.sections.length > 0);
        assert.equal(got.intent !== null, got.by === "change", name);
        assert.equal(finding.status, "open");
      }
    }
    assert.ok((by["change"] ?? 0) >= 10);
    t.diagnostic(JSON.stringify(by));
  });

  it("asks for exactly the required state", () => {
    const spec = (spoil: Spoil) => prepare(spoil).proposal.intent?.desiredSpec;
    // These are the shapes of the lanes of #89 and #90.
    assert.deepEqual(spec(weak), { value: "strict" });
    const origin = { pointsTo: "api-origin", ttl: 1, proxied: true };
    assert.deepEqual(spec({ rows: set("dns_records", "api", { proxied: false }) }), origin);
    assert.deepEqual(spec({ rows: drop("dns_records", "api") }), origin);
    const open = set("r2_buckets", "backups", { managedDomain: true });
    assert.deepEqual(spec({ rows: open }), { enabled: false });
  });

  it("leaves to a person what no lane can plan from a snapshot", () => {
    const cases = [
      set("dns_records", "mail", { target: "web-origin" }),
      set("waf_rules", "managed", { action: "log" }),
      set("access_policies", "admin-staff", { require: [] }),
      set("api_operations", "create-order", { mitigation: "log" }),
      set("r2_domains", "images", { minTls: "1.0" }),
    ];
    for (const rows of cases) {
      const { proposal } = prepare({ rows });
      const { by, intent, unsupportedChange } = proposal;
      assert.deepEqual([by, intent, unsupportedChange], ["person", null, null]);
    }
  });

  it("says when no lane offers the change", () => {
    const finding = only(found(weak));
    const got = propose(context(), finding, evidence(weak), new Set());
    assert.deepEqual([got.intent, got.unsupportedChange], [null, "zone.setting"]);
    const secret = prepare({ rows: set("worker_bindings", "shop-api", { kind: "json" }, 2) });
    assert.deepEqual([secret.proposal.intent, secret.proposal.by], [null, "person"]);
    assert.match(secret.proposal.steps.join(" "), /counts as disclosed/);
  });

  it("says when it knows no fix", () => {
    const [first] = RULES.rules.filter((r) => r.id === "cf.tls.ssl_mode");
    assert.ok(first);
    const rules = ruleSet([{ ...first, id: "cf.tls.new_rule" }]);
    const state = evidence(weak, START, PROFILE, rules);
    const finding = only(advance([], evaluate(state.snapshot, PROFILE, rules, START)));
    const got = propose(context(), finding, state, KINDS);
    assert.deepEqual([got.by, got.intent, got.steps], ["none", null, []]);
    assert.match(draftIssue(finding, got).body, /No steps are known/);
  });

  it("is refused for old evidence, other values and other projects", () => {
    const finding = only(found(weak));
    const write =
      (over: Spoil, who = context(), f: Finding = finding) =>
      () =>
        propose(who, f, evidence(over), KINDS);
    assert.throws(write({}), /no longer shows/);
    assert.throws(write({ rows: set("zone_settings", "ssl", { value: "full" }) }), /no longer/);
    assert.throws(write({ ...weak, at: START - 25 * HOUR }), /no longer shows/);
    assert.throws(write(weak, context({ projectKey: "borealis" })), /another project/);
    assert.throws(write(weak, context({ environment: "production" })), /another project/);
    assert.throws(write(weak, { ...context() }), /not made by the host/);
    assert.throws(write(weak, context(), { ...finding, status: "resolved" }), /only an open/);
  });

  it("gives the planner an intent that it accepts", async () => {
    // A stand-in for the lane of #89, which is not in this branch.
    const { proposal } = prepare(weak);
    const { intent } = proposal;
    assert.ok(intent);
    const seen: unknown[] = [];
    const kind = {
      ...{ kind: intent.changeKind, targetKind: "zone_setting", baseline: "value" },
      spec: {
        ...{ type: "object", additionalProperties: false, required: ["value"] },
        properties: { value: { enum: ["full", "strict"] } },
      },
      observers: { value: () => Promise.resolve({ state: { value: "off" } }) },
      plan: ({ spec, before }: { spec: unknown; before: unknown }) => {
        seen.push([spec, before]);
        return Promise.resolve({
          ...{ steps: [], recoveryLimits: [] },
          impact: { affects: [], notes: [], quota: null, cost: null },
        });
      },
    } as unknown as ChangeKind;
    const allowed = { allowed: true, reason: "ok", policyRevision: "p", grantRevision: "g" };
    const planner = new ChangePlanner({
      kinds: [kind],
      authorizer: { authorize: () => Promise.resolve(allowed) },
      journal: undefined as unknown as PlanJournal,
      ...({
        client: {},
        directory: {},
        manifest: {},
        clock: { now: () => START },
      } as unknown as Pick<
        ConstructorParameters<typeof ChangePlanner>[0],
        "client" | "directory" | "manifest" | "clock"
      >),
    });
    const { baselineRef } = await planner.baseline(context(), kind.kind, intent.target);
    // The stand-in plans no step, so the planner stops right after it checked everything.
    await assert.rejects(planner.plan(context(), { ...intent, baselineRef }), /already has/);
    assert.deepEqual(seen, [[{ value: "strict" }, { value: "off" }]]);
  });
});

describe("a draft issue", () => {
  it("says what a person needs, and is private", () => {
    const { finding, proposal } = prepare(weak);
    const got = draftIssue(finding, proposal);
    assert.equal(got.audience, "private");
    assert.match(got.title, /^\[urgent\] cf\.tls\.ssl_mode: ssl$/);
    for (const part of ["DRAFT", "Fix", "Rollback", "Retest", "synthetic", finding.findingRef]) {
      assert.ok(got.body.includes(part), part);
    }
    const milder = { ...proposal, steps: ["Do nothing."] };
    assert.throws(() => draftIssue(finding, milder), /about another finding/, "changed");
  });

  it("names every item that breaks the rule", () => {
    const { finding, proposal } = prepare({
      rows: (rows) => {
        for (const ruleset of ["first", "second"]) {
          add("waf_rules", ref("ruleset", "extra"), {
            ...{ phase: "http_request_firewall_custom", ruleset, action: "skip", enabled: true },
          })(rows);
        }
      },
    });
    const { body } = draftIssue(finding, proposal);
    assert.ok(body.includes("first") && body.includes("second"));
  });

  it("cannot be posted from here", () => {
    const names = Object.keys(remediation);
    assert.deepEqual(names.sort(), [
      ...["MAX_DISPOSITION_MS", "dispose", "draftIssue", "propose", "verify"],
    ]);
    // Nothing takes a client, a token or an address.
    assert.equal(draftIssue.length, 2);
  });
});

describe("a check after the fix", () => {
  it("resolves the finding when it is gone and nothing else broke", () => {
    const got = retest({});
    assert.deepEqual([got.outcome, got.finding.status, got.added], ["fixed", "resolved", []]);
    assert.equal(got.finding.events.at(-1)?.by, "person:checker");
  });

  it("does not take a plan, or a claim, for a fix", () => {
    const { finding } = prepare(weak);
    assert.equal(finding.status, "open");
    const still = retest(weak);
    assert.deepEqual([still.outcome, still.finding.status], ["still_there", "open"]);
    const milder = retest({ rows: set("zone_settings", "ssl", { value: "full" }) });
    assert.equal(milder.outcome, "still_there");
  });

  it("notices the same rule broken in another way", () => {
    const spoil: Spoil = { rows: set("waf_rules", "managed", { action: "log" }) };
    for (const rows of [
      set("waf_rules", "managed", { enabled: false }),
      drop("waf_rules", "managed"),
    ]) {
      const got = retest({ rows }, { spoil });
      assert.deepEqual([got.outcome, got.finding.status], ["still_there", "open"]);
    }
  });

  it("reports a control that broke on the way", () => {
    const got = retest({ rows: set("dns_records", "www", { proxied: false }) });
    assert.deepEqual([got.outcome, got.added.length], ["regression", 1]);
    assert.equal(got.finding.status, "open");
    const blind = retest({ rows: set("dns_records", "www", { proxied: null }) });
    assert.equal(blind.outcome, "unknown", "it may have broken");
  });

  it("does not blame the fix for what was wrong before", () => {
    const other = set("dns_records", "www", { proxied: false });
    const before = snapshot({
      at: START - 1,
      rows: (rows) => {
        weak.rows?.(rows);
        other(rows);
      },
    });
    const state = { snapshot: before, profile: PROFILE, rules: RULES, now: START };
    const finding = advance([], evaluate(before, PROFILE, RULES, START)).find(
      (f) => f.rule.id === "cf.tls.ssl_mode",
    );
    assert.ok(finding);
    const proposal = propose(context(), finding, state, KINDS);
    const after = evidence({ rows: other }, LATER);
    assert.equal(verify(checker(), finding, proposal, change, before, after).outcome, "fixed");
  });

  it("does not know when the evidence is partial, missing or older than the change", () => {
    const cases: Spoil[] = [
      { states: { zone_settings: "partial" } },
      { states: { zone_settings: "denied" } },
      { without: ["zone_settings"] },
      { rows: set("zone_settings", "ssl", { value: null }) },
      { rows: drop("zone_settings", "ssl") },
      { times: { zone_settings: START } },
      { times: { zone_settings: START + HOUR } },
    ];
    for (const spoil of cases) {
      const got = retest(spoil);
      assert.deepEqual([got.outcome, got.finding.status], ["unknown", "open"]);
    }
  });

  it("does not take a thing that is no longer listed for fixed, unless it was removed", () => {
    const cases: [Parameters<typeof set>, string][] = [
      [["r2_buckets", "backups", { managedDomain: true }], "backups"],
      [["r2_domains", "images", { minTls: "1.0" }], "images"],
      [["workers", "shop-api", { devUrl: true }], "shop-api"],
    ];
    for (const [spoiled, alias] of cases) {
      const spoil = { rows: set(...spoiled) };
      const after = { rows: drop(spoiled[0], alias) };
      const got = retest(after, { spoil });
      assert.deepEqual([got.outcome, got.finding.status], ["unknown", "open"], spoiled[0]);
      const { removed: _removed, ...untold } = change;
      assert.equal(retest(after, { spoil, change: untold as typeof change }).outcome, "unknown");
      const deleted = retest(after, { spoil, change: { ...change, removed: true } });
      assert.deepEqual([deleted.outcome, deleted.finding.status], ["fixed", "resolved"]);
      assert.equal(retest({}, { spoil }).outcome, "fixed");
      // Said to be removed, and still there.
      const still = retest(spoil, { spoil, change: { ...change, removed: true } });
      assert.equal(still.outcome, "still_there");
    }
  });

  it("notices when one of several things about a resource is no longer listed", () => {
    const spoil = { rows: set("worker_bindings", "shop-api", { kind: "json" }, 2) };
    const after: Spoil = {
      rows: (rows) => {
        const { items } = rows.worker_bindings;
        const mine = items.filter(([resource]) => resource.alias === "shop-api");
        rows.worker_bindings.items = items.filter((item) => item !== mine[2]);
      },
    };
    const got = retest(after, { spoil });
    assert.deepEqual([got.outcome, got.finding.status], ["unknown", "open"]);
    // As many as before, but one of them is another one.
    const renamed = retest(
      { rows: set("worker_bindings", "shop-api", { name: "NEW" }, 2) },
      { spoil },
    );
    assert.equal(renamed.outcome, "unknown");
  });

  it("confirms the fix of one of several things only if each can be told apart", () => {
    const resource = ref("ruleset", "extra");
    const refOf = (id: string) => itemRefOf("atlas", "waf_rules", id);
    const list =
      (...rules: [action: string, id?: string][]): NonNullable<Spoil["rows"]> =>
      (rows) => {
        for (const [action, id] of rules) {
          const fields = { phase: "http_request_firewall_custom", ruleset: "managed", action };
          const itemRef = id === undefined ? undefined : refOf(id);
          add("waf_rules", resource, { ...fields, enabled: true }, itemRef)(rows);
        }
      };
    type Rules = Parameters<typeof list>;
    const outcome = (before: Rules, after: Rules, removed = false) =>
      retest(
        { rows: list(...after) },
        { spoil: { rows: list(...before) }, change: { ...change, removed } },
      ).outcome;
    // Without a reference nobody can say which rule is which.
    const both: Rules = [["block"], ["skip"]];
    for (const after of [
      [["block"]],
      [["block"], ["block"]],
      [["block"], ["log"]],
      [["log"], ["log"], ["block"]],
    ] as Rules[]) {
      assert.equal(outcome(both, after), "unknown", JSON.stringify(after));
    }
    assert.equal(outcome(both, [["block"]], true), "fixed");
    assert.equal(outcome([["skip"]], [["log"]]), "fixed", "the only one there is");
    assert.equal(outcome([["skip"]], []), "unknown");
    assert.equal(outcome([["skip"]], [["log"], ["block"]]), "unknown");
    const known: Rules = [
      ["block", "a"],
      ["skip", "b"],
    ];
    const one = ["block", "a"] as [string, string];
    assert.equal(outcome(known, [one, ["log", "b"]]), "fixed");
    assert.equal(outcome(known, [one, one, ["log", "b"], ["log", "c"]]), "fixed");
    for (const after of [[one], [one, one], [one, ["log", "c"]], [one, ["log"]]] as Rules[]) {
      assert.equal(outcome(known, after), "unknown", JSON.stringify(after));
    }
    // An adapter gave two rules the same reference.
    const same: Rules = [one, ["skip", "a"]];
    assert.equal(outcome(same, [one]), "unknown");
    assert.equal(outcome([["skip", "b"]], [["log", "c"]]), "unknown", "another one took its place");
  });

  it("does not take the same name twice for two things", () => {
    const resource = ref("worker", "shop-api", "main");
    const packages =
      (...versions: string[]): NonNullable<Spoil["rows"]> =>
      (rows) => {
        for (const version of versions) {
          add("dependencies", resource, { package: "router-lib", version })(rows);
        }
      };
    const spoil = { rows: packages("3.0.1", "9.0.0") };
    assert.equal(retest({ rows: packages("9.0.0") }, { spoil }).outcome, "unknown");
    assert.equal(retest({ rows: packages("9.0.0", "9.0.0") }, { spoil }).outcome, "unknown");
    assert.equal(retest({ rows: packages("9.0.0", "9.0.1") }, { spoil }).outcome, "fixed");
  });

  it("is refused to whoever proposed or made the change, and to other projects", () => {
    const refuse = (who: Context, rule: RegExp) => {
      assert.throws(() => retest({}, { who }), rule);
    };
    refuse(checker({ principalId: context().principalId }), /somebody else/);
    refuse(checker({ principalId: change.by }), /somebody else/);
    refuse(checker({ projectKey: "borealis" }), /another project/);
    refuse({ ...checker() }, /not made by the host/);
  });

  it("is refused when the ground moved", () => {
    const [zone] = PROFILE.zones;
    assert.ok(zone);
    const easier = parseProfile({ ...PROFILE, zones: [{ ...zone, ssl: null }] });
    const rules = ruleSet(RULES.rules.map((r) => ({ ...r, version: r.version + 1 })));
    const other = only(found({ rows: set("workers", "shop-api", { devUrl: true }) }));
    const cases: [Parameters<typeof retest>[1], RegExp][] = [
      [{ before: snapshot() }, /not the baseline/],
      [{ profile: easier }, /the profile changed/],
      [{ rules }, /the rules changed/],
      [{ change: { ...change, at: iso(START - HOUR) } }, /older than the baseline/],
      [{ change: { ...change, at: "today" } }, /older than the baseline/],
      [{ change: { ...change, at: iso(START - 1) } }, /older than the proposal/],
      [{ change: { ...change, at: iso(LATER + 1) } }, /not finished/],
      [{ proposal: (p) => ({ ...p, preparedBy: "somebody" }) }, /about another finding/],
      [{ finding: () => other }, /about another finding/],
    ];
    for (const [over, rule] of cases) assert.throws(() => retest({}, over), rule);
  });

  it("needs a reading from after the problem was last seen", () => {
    // Changed at 13:00, seen again at 13:30, and then judged with a reading from 13:20.
    const seen = (at: number) => ({
      finding: (f: Finding) => {
        const { snapshot: s } = evidence(weak, at);
        return only(advance([f], evaluate(s, PROFILE, RULES, at)));
      },
    });
    const between = { at: START + HOUR + HOUR / 3 };
    assert.equal(retest(between, seen(START + 1.5 * HOUR)).outcome, "unknown");
    assert.equal(retest(between, seen(START + HOUR / 2)).outcome, "fixed");
    assert.equal(retest({}, seen(START + 1.5 * HOUR)).outcome, "fixed");
  });

  it("reports another known problem that is no longer the same", () => {
    const tls = (value: string) => set("zone_settings", "min_tls_version", { value });
    const spoil: Spoil = {
      rows: (rows) => {
        weak.rows?.(rows);
        tls("1.1")(rows);
      },
    };
    const before = evidence(spoil);
    const all = found(spoil);
    const finding = all.find((f) => f.condition === "ssl_mode_too_weak");
    const other = all.find((f) => f.condition === "min_tls_too_low");
    assert.ok(finding && other);
    const proposal = propose(context(), finding, before, KINDS);
    const check = (rows: NonNullable<Spoil["rows"]>) =>
      verify(checker(), finding, proposal, change, before.snapshot, evidence({ rows }, LATER));
    assert.equal(check(tls("1.1")).outcome, "fixed");
    const worse = check(tls("1.0"));
    assert.deepEqual([worse.outcome, worse.added], ["regression", [other.findingRef]]);
  });

  it("can close what somebody fixed without a proposal", () => {
    // The host writes one from the last evidence that showed it, at the time of that evidence.
    const [finding] = advance(
      found(weak),
      evaluate(evidence({}, LATER).snapshot, PROFILE, RULES, LATER),
    );
    assert.equal(finding?.status, "open");
    const old = evidence(weak);
    const proposal = propose(context(), finding, old, KINDS);
    const now = LATER + HOUR;
    const got = verify(checker(), finding, proposal, change, old.snapshot, evidence({}, now));
    assert.equal(got.finding.status, "resolved");
  });

  it("does not mix invented and real evidence", () => {
    const { finding, proposal, before } = prepare(weak);
    const seen = { ...finding, evidenceClass: "observed" as const };
    assert.throws(() => propose(context(), seen, evidence(weak), KINDS), /another kind/);
    assert.throws(() => retest({}, { finding: () => seen }), /another kind/);
    const after = evidence({}, LATER);
    const real = { ...after, snapshot: { ...after.snapshot, evidenceClass: "observed" as const } };
    assert.throws(() => verify(checker(), finding, proposal, change, before, real), /another kind/);
  });

  it("opens the finding again when the problem comes back", () => {
    const { finding } = retest({});
    const at = LATER + HOUR;
    const { snapshot: s } = evidence(weak, at);
    const [again] = advance([finding], evaluate(s, PROFILE, RULES, at));
    assert.equal(again?.status, "open");
    assert.deepEqual(
      again.events.map((e) => e.kind),
      ["opened", "resolved", "reopened"],
    );
  });
});

describe("a decision to leave it", () => {
  const people: People = (_, id) =>
    id === "person:owner" ? "owner" : id === "person:reviewer" ? "reviewer" : null;
  const decision = {
    decision: "accepted_risk" as const,
    ...{ reason: "planned_move", evidenceRef: "decision-9", expiresAt: iso(START + 24 * HOUR) },
  };
  const as = (principalId: string) => context({ principalId });
  const mild: Spoil = { rows: set("workers", "shop-api", { devUrl: true }) };

  it("belongs to a person, and to the owner for serious ones", () => {
    const decide = (spoil: Spoil, who: string) =>
      dispose(as(who), only(found(spoil)), decision, people, START).status;
    assert.equal(decide(mild, "person:reviewer"), "accepted");
    assert.equal(decide(weak, "person:owner"), "accepted");
    assert.throws(() => decide(weak, "person:reviewer"), /only the owner/);
    assert.throws(() => decide(mild, "agent:fixture"), /only a person/);
    const played = parseProfile({
      ...PROFILE,
      severities: [
        { ruleId: "cf.tls.ssl_mode", severity: "low", owner: "person:owner", reason: "test" },
      ],
    });
    const lowered = only(
      advance([], evaluate(snapshot({ ...weak, at: START }), played, RULES, START)),
    );
    assert.equal(lowered.severity, "low");
    assert.throws(() => dispose(as("person:reviewer"), lowered, decision, people, START), /owner/);
  });

  it("needs a code, a reference and an end", () => {
    const bad = [
      { reason: "It is fine, trust me" },
      { evidenceRef: "" },
      { expiresAt: "never" },
      { expiresAt: iso(START) },
      { expiresAt: iso(START + 91 * 24 * HOUR) },
    ];
    for (const over of bad) {
      const finding = only(found(mild));
      const all = { ...decision, ...over };
      assert.throws(() => dispose(as("person:owner"), finding, all, people, START), /invalid/);
    }
    const elsewhere = context({ principalId: "person:owner", projectKey: "borealis" });
    const finding = only(found(mild));
    assert.throws(() => dispose(elsewhere, finding, decision, people, START), /another project/);
  });

  it("keeps the record of a false positive after the rule changed", () => {
    const wrong = { ...decision, decision: "false_positive" as const };
    const kept = dispose(as("person:reviewer"), only(found(mild)), wrong, people, START);
    const rules = ruleSet(RULES.rules.map((r) => ({ ...r, version: r.version + 1 })));
    const report = evaluate(evidence(mild, START + 1).snapshot, PROFILE, rules, START + 1);
    const [next] = advance([kept], report);
    assert.equal(next?.status, "open");
    assert.deepEqual(
      next.events.map((e) => [e.kind, e.by]),
      [
        ["opened", null],
        ["accepted", "person:reviewer"],
        ["changed", null],
      ],
    );
  });
});
