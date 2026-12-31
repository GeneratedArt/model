import assert from "node:assert/strict";
import { test } from "node:test";
import { compileSchema, ConnectorError } from "@generatedart/cloudflare";
import {
  incidentFingerprint,
  parseChange,
  signalDigest,
  signalGaps,
  windowOf,
  type Signal,
} from "@generatedart/cloudflare/signals/contracts";
import {
  buildReport,
  CANDIDATES,
  createIncidentReport,
  DEFAULT_CORRELATION,
  detect,
  draftIssue,
  History,
  inspectIncident,
  noteFromModel,
  PACKET_OUTCOME_SCHEMA,
  PACKET_SCHEMA,
  PACKETS_OUTCOME_SCHEMA,
  type DetectionRule,
  type IncidentPacket,
} from "@generatedart/cloudflare/signals/incidents";
import { context, MIN, NOW, receipt, run } from "../contracts/provider.ts";
import { SCENARIOS, stage, TIMEOUT, WINDOW, type Minute, type Scenario } from "./scenarios.ts";

const query = { scopeAlias: "main", window: WINDOW };
const checkPackets = compileSchema(PACKETS_OUTCOME_SCHEMA, "malformed_response");
const checkPacket = compileSchema(PACKET_OUTCOME_SCHEMA, "malformed_response");
const checkPacketData = compileSchema(PACKET_SCHEMA, "malformed_response");

async function investigate(scenario: Scenario) {
  const p = stage(scenario);
  const outcome = await createIncidentReport(p, context(), query);
  checkPackets(JSON.parse(JSON.stringify(outcome)));
  assert.ok(outcome.data, outcome.error?.reason);
  return { p, outcome, packets: outcome.data.packets };
}
const incidentsOf = (packets: readonly IncidentPacket[]) => packets.map((p) => p.report.incident);

for (const [key, scenario] of Object.entries(SCENARIOS) as [string, Scenario][]) {
  void test(`scenario ${key}: ${scenario.name}`, async () => {
    const { packets } = await investigate(scenario);
    const incidents = incidentsOf(packets);
    const { expected } = scenario;
    const pair = (a: readonly string[], b: readonly string[]) => (a.join() < b.join() ? -1 : 1);
    assert.deepEqual(
      incidents.map((i) => [i.condition, i.status]).sort(pair),
      expected.incidents.map(([...one]) => one).sort(pair),
    );
    if (expected.leading !== undefined) {
      const first = incidents.find((i) => i.condition === expected.incidents[0]?.[0]);
      const best = first?.hypotheses[0];
      assert.deepEqual([best?.id, best?.confidence], [...expected.leading]);
    }
    for (const { report, draft } of packets) {
      // Several explanations, none of them called the cause.
      assert.ok(report.incident.hypotheses.length >= 2);
      for (const { causeEstablished } of report.incident.hypotheses) {
        assert.equal(causeEstablished, false);
      }
      assert.match(draft.body, /did not happen to a real service/);
      assert.equal(draft.posted, false);
    }
  });
}

const find = (packets: readonly IncidentPacket[], condition: string) => {
  const packet = packets.find((p) => p.report.incident.condition === condition);
  assert.ok(packet, condition);
  return packet;
};
const hypothesis = ({ report }: IncidentPacket, id: string) => {
  const found = report.incident.hypotheses.find((h) => h.id === id);
  assert.ok(found, id);
  return found;
};

void test("the same evidence gives the same report, byte for byte", async () => {
  const [a, b] = [await investigate(SCENARIOS.both), await investigate(SCENARIOS.both)];
  assert.equal(JSON.stringify(a.packets), JSON.stringify(b.packets));
  assert.equal(new Set(a.packets.map((p) => p.report.digest)).size, 4);
});

void test("simultaneous incidents are named and not merged or blamed on each other", async () => {
  const { packets } = await investigate(SCENARIOS.both);
  const [build, queue] = [find(packets, "build_failure"), find(packets, "queue_dead_letters")];
  assert.deepEqual(build.report.incident.affectedAliases, ["pages"]);
  assert.deepEqual(queue.report.incident.affectedAliases, ["previews"]);
  assert.ok(build.report.concurrent.includes(queue.report.incident.fingerprint));
  assert.ok(!JSON.stringify(build.report.incident.hypotheses).includes("queue."));
});

void test("a missing build log is named and keeps the confidence down", async () => {
  const { packets, outcome } = await investigate(SCENARIOS.pagesBuild);
  const packet = find(packets, "build_failure");
  const best = hypothesis(packet, "source_change_broke_build");
  assert.deepEqual(best.missing, ["the build log is not available"]);
  assert.ok(packet.report.missing.includes("build log pages: unavailable"));
  assert.match(packet.draft.body, /build log pages: unavailable/);
  assert.equal(outcome.status, "partial");
  const other = hypothesis(packet, "build_environment_changed");
  assert.equal(other.contradicting.length, 1);
});

void test("a deployment before the onset is a lead and never more", async () => {
  const { packets } = await investigate(SCENARIOS.afterDeployment);
  const packet = find(packets, "queue_dead_letters");
  const lead = hypothesis(packet, "recent_deployment");
  assert.deepEqual([lead.confidence, lead.supporting.length], ["medium", 1]);
  assert.match(packet.report.rollback, /needs its own plan and approval/);
  assert.deepEqual(
    packet.report.related.map((r) => [r.relation, r.deltaMs]),
    [["before", 30 * MIN]],
  );
  const without = find((await investigate(SCENARIOS.previewTimeout)).packets, "queue_dead_letters");
  assert.equal(hypothesis(without, "recent_deployment").confidence, "low");
  assert.match(without.report.rollback, /nothing known to go back to/);
});

void test("a deployment at the moment of the onset has no order", async () => {
  const [entry] = SCENARIOS.afterDeployment.receipts;
  const late = receipt({
    ...{ id: "rcp_deploy-late", action: "deploy", startedAt: "2026-01-10T10:50:00.000Z" },
    ...{ finishedAt: "2026-01-10T10:51:00.000Z", createdAt: "2026-01-10T10:51:00.000Z" },
  });
  const { packets } = await investigate({
    ...SCENARIOS.afterDeployment,
    receipts: [{ ...entry, receipt: late }],
  });
  const lead = hypothesis(find(packets, "queue_dead_letters"), "recent_deployment");
  assert.deepEqual([lead.confidence, lead.supporting, lead.missing.length], ["low", [], 1]);
});

void test("without logs the report says what it could not see", async () => {
  const { packets } = await investigate(SCENARIOS.logsDenied);
  const packet = find(packets, "queue_dead_letters");
  assert.ok(packet.report.missing.includes("logs render: forbidden"));
  const best = hypothesis(packet, "capture_exceeds_time_limit");
  assert.deepEqual(best.missing, ["log.render_timeout was not measured"]);
});

void test("a silence that follows an incident is not a recovery", async () => {
  const { packets } = await investigate(SCENARIOS.goesDark);
  const { report } = find(packets, "queue_dead_letters");
  assert.equal(report.incident.status, "unverified");
  assert.ok(report.missing.some((line) => line.startsWith("queue.dead_lettered: no_rows")));
});

void test("a returning condition is a new incident that names the old one", async () => {
  const [first, second] = incidentsOf((await investigate(SCENARIOS.revived)).packets);
  assert.equal(first?.revivedFrom, null);
  assert.equal(second?.revivedFrom, first.fingerprint);
  assert.notEqual(second.fingerprint, first.fingerprint);
});

void test("the report quotes no log text, provider ID or address", async () => {
  const { outcome } = await investigate(SCENARIOS.previewTimeout);
  const text = JSON.stringify(outcome);
  assert.ok(!text.includes(TIMEOUT));
  assert.ok(!/fixture-render-worker|a{32}|e{32}/.test(text));
});

void test("an incident is found only by the same principal in a still-granted scope", async () => {
  const { p, packets } = await investigate(SCENARIOS.previewTimeout);
  const [packet] = packets;
  assert.ok(packet);
  const args = { incidentRef: packet.report.incident.fingerprint };
  const found = await inspectIncident(p, context(), args);
  checkPacket(JSON.parse(JSON.stringify(found)));
  assert.deepEqual(found.data, packet);
  const unknown = { incidentRef: `sha256:${"0".repeat(64)}` };
  const nothing = await inspectIncident(p, context(), unknown);
  for (const other of [
    { projectKey: "borealis" },
    { environment: "production" as const },
    { principalId: "agent:another-caller" },
  ]) {
    const outcome = await inspectIncident(p, context(other), args);
    // The same answer as for an incident that never was.
    assert.deepEqual([outcome.data, outcome.error], [null, nothing.error]);
  }
  assert.equal(nothing.error?.code, "not_found");
  const revoked = await inspectIncident({ ...p, system: () => null }, context(), args);
  assert.deepEqual([revoked.data, revoked.error], [null, nothing.error]);
});

void test("receipts of another project are refused and not described", async () => {
  const foreign = receipt({ project: "borealis", outcome: "fail", reasonCode: "check_failed" });
  const { packets, outcome } = await investigate({
    ...SCENARIOS.healthy,
    receipts: [{ receipt: foreign, alias: "pages", kind: "build" }],
  });
  assert.equal(packets.length, 0);
  assert.ok(outcome.provenance.coverage.missing.includes("receipt pages: policy_denied"));
  assert.ok(!JSON.stringify(outcome).includes("borealis"));
});

void test("a wrong scope, window or project reads nothing", async () => {
  for (const [who, args, code] of [
    [context(), { ...query, scopeAlias: "other" }, "policy_denied"],
    [context({ projectKey: "borealis" }), query, "policy_denied"],
    [context(), { ...query, window: { start: WINDOW.end, end: WINDOW.start } }, "invalid_request"],
    [context(), { ...query, postTo: "example/fixture" }, "invalid_request"],
  ] as const) {
    const p = stage(SCENARIOS.healthy);
    const outcome = await createIncidentReport(p, who, args);
    assert.deepEqual([outcome.error?.code, p.client.calls.length], [code, 0]);
  }
});

void test("no incident and no data are different answers", async () => {
  const healthy = await investigate(SCENARIOS.healthy);
  assert.equal(healthy.packets.length, 0);
  const dark = stage({ ...SCENARIOS.healthy, minute: () => ({ silent: true }) });
  const outcome = await createIncidentReport(dark, context(), query);
  assert.equal(outcome.status, "partial");
  assert.ok(outcome.provenance.coverage.missing.includes("worker.requests: no_rows"));
});

// The detector by itself

const rule: DetectionRule = {
  ...{ id: "test_rule", kind: "queue.dead_lettered", per: null, activity: null },
  ...{ demand: [], unless: null, trend: null, maxIdleMs: null, minEvents: 0 },
  ...{ open: 5, close: 2, openAfter: 2, closeAfter: 2, maxAgeMs: 60 * MIN, contiguous: true },
};
const seen = (signals: Signal[], one: Partial<DetectionRule> = {}, now = NOW) =>
  detect("main", signals, now, [{ ...rule, ...one }]).map(({ incident: i }) => [
    ...[i.firstSeen.slice(14, 16), i.lastSeen.slice(14, 16), i.status],
  ]);

void test("opening and closing each need their own level, several times in a row", () => {
  assert.deepEqual(seen(run([5, 0, 5, 0, 5])), []);
  assert.deepEqual(seen(run([0, 5, 6, 4, 3, 2, 2])), [["01", "05", "recovered"]]);
  assert.deepEqual(seen(run([5, 5, 2, 3, 2, 3])), [["00", "06", "open"]]);
  assert.deepEqual(seen(run([5, 5, 2])), [["00", "02", "open"]]);
});

void test("a gap proves neither trouble nor its end", () => {
  assert.deepEqual(seen(run([5, null, 5])), []);
  assert.deepEqual(seen(run([5, 5, 2, null, 2])), [["00", "02", "open"]]);
  assert.deepEqual(seen(run([5, 5, null, null])), [["00", "02", "unverified"]]);
  // Windows that do not touch are not in a row.
  const [a, , b] = run([5, 0, 5]);
  assert.ok(a && b);
  assert.deepEqual(seen([a, b]), []);
  assert.deepEqual(seen([a, b], { contiguous: false }), [["00", "03", "open"]]);
});

void test("part of a count can open an incident and never close one", () => {
  const cut = { coverage: { state: "partial", reason: "truncated" } } as const;
  assert.deepEqual(seen(run([5, 5], cut)), [["00", "02", "open"]]);
  const later = run([0, 0, 1, 1], cut).slice(2);
  assert.deepEqual(seen([...run([5, 5]), ...later]), [["00", "02", "open"]]);
  const lag = { ...cut, kind: "queue.lag", unit: "milliseconds" } as const;
  assert.deepEqual(seen(run([5, 5], lag), { kind: "queue.lag" }), []);
});

void test("old samples do not describe the present", () => {
  const signals = run([5, 5, 0, 0]);
  const end = Date.parse("2026-01-10T11:04:00.000Z");
  assert.equal(seen(signals, {}, end + 60 * MIN)[0]?.[2], "recovered");
  assert.equal(seen(signals, {}, end + 60 * MIN + 1)[0]?.[2], "unverified");
  const open = run([5, 5]);
  assert.equal(seen(open, { maxAgeMs: 10 * MIN })[0]?.[2], "unverified");
  // Readings from the future are not used.
  assert.deepEqual(seen(open, {}, NOW - 5 * MIN), []);
});

void test("a rate needs enough events", () => {
  const rate = { kind: "worker.errors", per: "worker.requests", open: 0.5, close: 0.1 } as const;
  const worker = { unit: "count", scopeAlias: "render" } as const;
  const both = (errors: (number | null)[], requests: (number | null)[]) => [
    ...run(errors, { ...worker, kind: "worker.errors" }),
    ...run(requests, { ...worker, kind: "worker.requests" }),
  ];
  const check = (e: (number | null)[], r: (number | null)[]) =>
    seen(both(e, r), { ...rate, minEvents: 10 });
  assert.deepEqual(check([9, 9], [9, 9]), []);
  assert.deepEqual(check([9, 9], [18, 18]), [["00", "02", "open"]]);
  assert.deepEqual(check([9, 9], [18, null]), []);
  assert.deepEqual(check([0, 0], [0, 0]), []);
});

void test("repeated alerts, other orders and other scopes do not change an incident", () => {
  const signals = run([5, 6, 0, 0]);
  const once = detect("main", signals, NOW, [rule]);
  assert.deepEqual(detect("main", [...signals, ...signals].reverse(), NOW, [rule]), once);
  const more = [...signals, ...run([7, 7], { scopeAlias: "other" })];
  const both = detect("main", more, NOW, [rule]);
  assert.equal(both.length, 2);
  assert.ok(both.some((d) => d.incident.fingerprint === once[0]?.incident.fingerprint));
  // A longer history of the same incident keeps its name.
  const longer = detect("main", run([5, 6, 7, 8, 0, 0]), NOW, [rule]);
  assert.equal(longer[0]?.incident.fingerprint, once[0]?.incident.fingerprint);
});

void test("a rule that could flap or never close is refused", () => {
  for (const bad of [{ close: 5 }, { openAfter: 0 }, { closeAfter: 0.5 }, { maxAgeMs: 0 }]) {
    assert.throws(() => seen([], bad), /not usable/);
  }
});

void test("a report refuses evidence of another project", () => {
  const signals = run([5, 6]);
  const all = detect("main", signals, NOW, [rule]);
  const [detected] = all;
  assert.ok(detected);
  const input = {
    detected,
    all,
    signals,
    changes: [],
    gaps: [],
    correlation: DEFAULT_CORRELATION,
  };
  assert.ok(buildReport(input));
  const foreign = run([1], { project: "borealis" });
  assert.throws(() => buildReport({ ...input, signals: [...signals, ...foreign] }), /another/);
  const production = run([1], { environment: "production" });
  assert.throws(() => buildReport({ ...input, signals: production }), /another/);
});

void test("what a model says stays outside the report, plain and unverified", async () => {
  const { packets } = await investigate(SCENARIOS.previewTimeout);
  const report = packets[0]?.report;
  assert.ok(report);
  const before = draftIssue(report).body;
  const note = noteFromModel(
    report,
    "example-model",
    "It is **certain**. @everyone see [this](https://example.test/x) <img src=x> `rm`",
  );
  assert.equal(note.verified, false);
  assert.equal(note.reportDigest, report.digest);
  assert.ok(!/[@<>`*[\]]|example\.test/.test(note.text), note.text);
  assert.equal(draftIssue(report).body, before);
  assert.throws(() => noteFromModel(report, "A model\nsays", "x"), /not a name/);
});

void test("no candidate explanation can be certain and each says how to check it", () => {
  assert.equal(new Set(CANDIDATES.map((c) => c.id)).size, CANDIDATES.length);
  for (const { ceiling, id, diagnose, verify, statement } of CANDIDATES) {
    assert.ok(diagnose.length > 0 && verify.length > 0, id);
    assert.ok(!/certain|proven|root cause/i.test(statement));
    if (["recent_deployment", "source_change_broke_build"].includes(id)) {
      assert.equal(ceiling, "medium");
    }
  }
});

/** Best explanation when these signals surround the incident of minutes 3 and 4. */
function explain(id: string, context_: Signal[]) {
  const signals = [...run([0, 0, 0, 5, 6, 0]), ...context_];
  const all = detect("main", signals, NOW, [{ ...rule, id: "queue_delay" }]);
  const [detected] = all;
  assert.ok(detected);
  const input = { detected, all, signals, changes: [], gaps: signalGaps(signals) };
  const { incident } = buildReport({ ...input, correlation: DEFAULT_CORRELATION });
  const found = incident.hypotheses.find((h) => h.id === id);
  assert.ok(found);
  return { supports: found.supporting.length, against: found.contradicting.length, incident };
}

void test("only what was measured during an incident explains it", () => {
  const timeouts = (values: (number | null)[]) => {
    const list = run(values, { kind: "log.render_timeout", scopeAlias: "render" });
    const { supports, against } = explain("capture_exceeds_time_limit", list);
    return [supports, against];
  };
  assert.deepEqual(timeouts([0, 0, 0, 1, 0, 0]), [1, 0]);
  // The windows just before and just after touch the incident and are not part of it.
  assert.deepEqual(timeouts([9, 9, 9, 0, 0, 9]), [0, 1]);
  assert.deepEqual(timeouts([9, 9, 9, null, null, 9]), [0, 0]);
});

void test("a rise is measured against the time before the incident", () => {
  const backlog = (values: (number | null)[]) => {
    const list = run(values, { kind: "queue.backlog", unit: "messages" });
    const { supports, against } = explain("consumer_capacity", list);
    return [supports, against];
  };
  assert.deepEqual(backlog([10, 10, 10, 20, 5, 0]), [1, 0]);
  assert.deepEqual(backlog([10, 10, 10, 19, 5, 90]), [0, 1]);
  assert.deepEqual(backlog([null, null, null, 500, 500, 0]), [0, 0]);
  assert.deepEqual(backlog([10, 10, 10, null, null, 0]), [0, 0]);
});

void test("a report is synthetic as soon as one piece of its evidence is", () => {
  const evidenceClass = "observed" as const;
  const real = detect("main", run([5, 6], { evidenceClass }), NOW, [rule])[0]?.incident;
  assert.equal(real?.evidenceClass, "observed");
  const mixed = [...run([5], { evidenceClass }), ...run([5, 6]).slice(1)];
  assert.equal(detect("main", mixed, NOW, [rule])[0]?.incident.evidenceClass, "synthetic");
});

void test("of several incidents only the newest can be stale", () => {
  const list = run([5, 5, 0, 0, 5, 5, 0, 0]);
  const end = Date.parse("2026-01-10T11:08:00.000Z");
  assert.deepEqual(
    seen(list, {}, end + 61 * MIN).map((one) => one[2]),
    ["recovered", "unverified"],
  );
});

void test("a zero from an incomplete reading does not speak against a cause", () => {
  const cut = { state: "partial", reason: "truncated" } as const;
  const list = run([0, 0, 0, 0, 0, 0], { kind: "log.render_timeout", coverage: cut });
  const { supports, against } = explain("capture_exceeds_time_limit", list);
  assert.deepEqual([supports, against], [0, 0]);
});

void test("a failed build is compared with the last good build of the same job", async () => {
  const [good, bad] = SCENARIOS.pagesBuild.receipts;
  assert.ok(good && bad);
  const compared = async (receipts: Scenario["receipts"] & object) => {
    const { packets } = await investigate({ ...SCENARIOS.pagesBuild, receipts });
    const { report } = find(packets, "build_failure");
    return report.incident.hypotheses
      .find((h) => h.id === "source_change_broke_build")
      ?.missing.includes("no earlier successful build to compare with");
  };
  assert.equal(await compared([good, bad]), false);
  assert.equal(await compared([{ ...good, alias: "other" }, bad]), true);
  assert.equal(await compared([bad]), true);
  // A good build after the failed one is no baseline for it.
  const later = SCENARIOS.buildRepaired.receipts.at(-1);
  const early = SCENARIOS.buildRepaired.receipts[0];
  assert.ok(later && early);
  assert.equal(await compared([early, later]), true);
});

void test("concurrent means overlapping in time, and never the incident itself", async () => {
  const { packets } = await investigate(SCENARIOS.revived);
  assert.deepEqual(
    packets.map((p) => p.report.concurrent),
    [[], []],
  );
});

void test("only a deployment that came first is offered for a rollback", async () => {
  const [entry] = SCENARIOS.afterDeployment.receipts;
  const built = { ...entry, kind: "build" as const };
  const rollback = async (receipts: Scenario["receipts"] & object) => {
    const { packets } = await investigate({ ...SCENARIOS.afterDeployment, receipts });
    return find(packets, "queue_dead_letters").report.rollback;
  };
  assert.match(await rollback([entry]), /^Candidate/);
  assert.match(await rollback([built]), /^No deployment/);
  const at = "2026-01-10T11:30:00.000Z";
  const after = receipt({
    ...{ id: "rcp_deploy-after", action: "deploy", startedAt: at, finishedAt: at, createdAt: at },
  });
  assert.match(await rollback([{ ...entry, receipt: after }]), /^No deployment/);
});

void test("the timeline runs forward and names a receipt or signal for each entry", async () => {
  const { packets } = await investigate(SCENARIOS.afterDeployment);
  const { timeline } = find(packets, "queue_dead_letters").report;
  const times = timeline.map((entry) => entry.at);
  assert.deepEqual(times, [...times].sort());
  assert.match(timeline[0]?.event ?? "", /^deployment render succeeded at 444444444444$/);
  assert.ok(timeline.every(({ ref }) => /^(sha256:|rcp_)/.test(ref)));
});

void test("a long history keeps the newest incidents and says that older ones exist", async () => {
  // Dead letters every fourth minute with three good minutes between: a new incident each time.
  const minute = (n: number) => (n % 4 === 0 ? { deadLettered: 1 } : {});
  const { packets, outcome } = await investigate({ ...SCENARIOS.revived, minute });
  assert.equal(packets.length, 20);
  assert.ok(outcome.provenance.coverage.missing.includes("older incidents: left out"));
});

void test("a long timeline is cut and says so", async () => {
  const lines = async (length: number) => {
    const minute = (n: number) => (n < length ? { deadLettered: 1 } : {});
    const { packets } = await investigate({ ...SCENARIOS.ongoing, minute });
    const { timeline, missing } = find(packets, "queue_dead_letters").report;
    return [timeline.length, missing.filter((line) => line.startsWith("timeline"))];
  };
  // Three more samples show the recovery.
  assert.deepEqual(await lines(57), [60, []]);
  assert.deepEqual(await lines(58), [60, ["timeline: 1 more"]]);
});

// Found in review

void test("no dead letters from a consumer that is down is not a recovery", async () => {
  const minute = (n: number) => {
    if (n < 60) return {};
    return n < 65 ? { deadLettered: 1 } : { consumed: 0 };
  };
  const { packets } = await investigate({ ...SCENARIOS.revived, minute });
  const { incident } = find(packets, "queue_dead_letters").report;
  assert.equal(incident.status, "unverified");
});

void test("a timeout long after an incident does not explain it", async () => {
  // Both are in the same hour, which is as finely as the logs are read.
  const minute = (n: number) => {
    if (n >= 12 && n < 16) return { deadLettered: 1, failed: 3, logs: ["stored"] };
    return { logs: [n === 64 ? TIMEOUT : "stored"] };
  };
  const { packets } = await investigate({ ...SCENARIOS.revived, minute });
  const h = hypothesis(find(packets, "queue_dead_letters"), "capture_exceeds_time_limit");
  assert.deepEqual([h.confidence, h.contradicting.length], ["low", 1]);
});

/** Asks for several windows of one scenario, one after the other, with one memory. */
type Ask = readonly [from: number, to: number];
const follow = (scenario: Scenario, ...windows: Ask[]) => followOn(stage(scenario), ...windows);
async function followOn(p: ReturnType<typeof stage>, ...windows: Ask[]) {
  const start = Date.parse(WINDOW.start);
  const seenBy = [];
  for (const [from, to] of windows) {
    const window = windowOf(start + from * MIN, start + to * MIN);
    const outcome = await createIncidentReport(p, context(), { scopeAlias: "main", window });
    assert.ok(outcome.data, outcome.error?.reason);
    seenBy.push(incidentsOf(outcome.data.packets));
  }
  return seenBy;
}

void test("an incident keeps its name while the window moves over it", async () => {
  const minute = (n: number) => (n >= 30 && n < 100 ? { deadLettered: 1 } : {});
  const scenario = { ...SCENARIOS.revived, minute };
  const seenBy = await follow(scenario, [0, 60], [40, 80], [85, 95], [105, 120], [110, 120]);
  const [first, second, afterHole, over, later] = seenBy.map((list) => list[0]);
  assert.ok(first);
  for (const one of [second, afterHole, over]) {
    assert.equal(one?.fingerprint, first.fingerprint);
    assert.equal(one.firstSeen, first.firstSeen);
  }
  assert.deepEqual([first.status, over?.status], ["unverified", "recovered"]);
  // Once it is known to be over, a quiet window has nothing to report.
  assert.equal(later, undefined);
  assert.equal(
    seenBy.every((list) => list.length <= 1),
    true,
  );
});

void test("asking twice changes nothing, and a return names the incident before it", async () => {
  const [once, twice] = await follow(SCENARIOS.revived, [0, 120], [0, 120]);
  assert.deepEqual(
    twice?.map((i) => [i.fingerprint, i.status, i.lastSeen, i.revivedFrom]),
    once?.map((i) => [i.fingerprint, i.status, i.lastSeen, i.revivedFrom]),
  );
  const [first, second] = await follow(SCENARIOS.revived, [0, 60], [80, 120]);
  assert.equal(second?.[0]?.revivedFrom, first?.[0]?.fingerprint);
  assert.notEqual(second?.[0]?.fingerprint, first?.[0]?.fingerprint);
});

void test("a stored report stays as old and as incomplete as it was", async () => {
  const { p, packets, outcome } = await investigate(SCENARIOS.logsDenied);
  const incidentRef = packets[0]?.report.incident.fingerprint;
  p.clock.advance(12 * 60 * MIN);
  const who = context({ deadline: "2026-01-11T12:00:00.000Z" });
  const later = await inspectIncident(p, who, { incidentRef });
  assert.equal(later.status, "partial");
  assert.equal(later.provenance.observedAt, outcome.provenance.observedAt);
  assert.deepEqual(later.provenance.coverage.missing, outcome.provenance.coverage.missing);
});

void test("a system without parts is not a quiet one", async () => {
  const p = {
    ...stage(SCENARIOS.healthy),
    system: () => ({ workers: [], queues: [], receipts: [] }),
  };
  const outcome = await createIncidentReport(p, context(), query);
  assert.equal(outcome.status, "partial");
  assert.deepEqual(outcome.provenance.coverage.missing, ["system: nothing is listed"]);
});

// Found in the second review: what is known decides, and not the order of the questions

const essence = (list: ReturnType<typeof incidentsOf>) =>
  list.map((i) => ({
    ...{ ref: i.fingerprint, status: i.status, from: i.firstSeen, to: i.lastSeen },
    ...{ revivedFrom: i.revivedFrom, best: i.hypotheses.map((h) => [h.id, h.confidence]) },
  }));

void test("the order and size of the windows do not change what is found", async () => {
  const minute = (n: number) =>
    (n >= 20 && n < 30) || n >= 90
      ? { deadLettered: 1, failed: 3, logs: [TIMEOUT] }
      : { logs: ["stored"] };
  const scenario = { ...SCENARIOS.revived, minute };
  const [once] = await follow(scenario, [0, 120]);
  assert.equal(once?.length, 2);
  assert.equal(once[1]?.revivedFrom, once[0]?.fingerprint);
  const plans: Ask[][] = [
    [
      [0, 60],
      [0, 25],
      [60, 120],
    ],
    [
      [60, 120],
      [25, 60],
      [0, 25],
    ],
    [
      [90, 120],
      [22, 40],
      [0, 30],
      [30, 95],
    ],
  ];
  for (const plan of plans) {
    const all = (await follow(scenario, ...plan, [0, 120])).at(-1);
    assert.deepEqual(all && essence(all), essence(once), JSON.stringify(plan));
  }
});

void test("a question about the past does not reopen what has ended", async () => {
  const minute = (n: number) => ((n >= 20 && n < 30) || n >= 90 ? { deadLettered: 1 } : {});
  const scenario = { ...SCENARIOS.revived, minute };
  const [first, middle, last] = await follow(scenario, [0, 60], [0, 25], [90, 110]);
  assert.deepEqual(middle && essence(middle), first && essence(first));
  assert.equal(last?.length, 1);
  assert.equal(last[0]?.revivedFrom, first?.[0]?.fingerprint);
  assert.notEqual(last[0]?.fingerprint, first?.[0]?.fingerprint);
});

void test("a quiet window later does not weaken what the onset showed", async () => {
  const minute = (n: number) =>
    n >= 10 && n < 29 ? { deadLettered: 1, failed: 3, logs: [TIMEOUT] } : { logs: ["stored"] };
  const [first, second] = await follow({ ...SCENARIOS.revived, minute }, [0, 30], [30, 60]);
  const best = (list = first) => list?.[0]?.hypotheses[0];
  assert.deepEqual([best()?.id, best()?.confidence], ["capture_exceeds_time_limit", "high"]);
  assert.deepEqual([best(second)?.id, best(second)?.confidence], [best()?.id, "high"]);
  // It ended, but the newest sample is over an hour old.
  assert.deepEqual(
    [second?.[0]?.lastSeen, second?.[0]?.status],
    [first?.[0]?.lastSeen, "unverified"],
  );
});

void test("what an earlier reading lacked stays missing until it is read", async () => {
  const minute = (n: number) => (n >= 10 && n < 100 ? { deadLettered: 1 } : { logs: ["stored"] });
  const p = stage({ ...SCENARIOS.revived, minute });
  const telemetry = "telemetry.events.query";
  const works = p.client.handlers[telemetry];
  assert.ok(works);
  p.client.handlers[telemetry] = () => {
    throw new ConnectorError("forbidden", "test");
  };
  await followOn(p, [0, 30]);
  p.client.handlers[telemetry] = works;
  const ask = async (from: number, to: number) => {
    const start = Date.parse(WINDOW.start);
    const window = windowOf(start + from * MIN, start + to * MIN);
    const outcome = await createIncidentReport(p, context(), { scopeAlias: "main", window });
    return outcome.provenance.coverage.missing;
  };
  const later = await ask(40, 60);
  assert.ok(later.includes("logs render: forbidden"));
  // Nobody asked about the ten minutes between.
  assert.ok(later.includes("history: not_read"));
  const all = await ask(0, 60);
  assert.ok(!all.includes("logs render: forbidden") && !all.includes("history: not_read"));
});

void test("a quiet queue recovers, and a stopped consumer does not", async () => {
  const status = async (idle: Minute) => {
    const minute = (n: number) => {
      if (n === 5 || n === 110) return { deadLettered: 1 };
      return n % 2 === 0 ? {} : idle;
    };
    const { packets } = await investigate({ ...SCENARIOS.revived, minute });
    return incidentsOf(packets)
      .filter((i) => i.condition === "queue_dead_letters")
      .map((i) => [i.firstSeen.slice(11, 16), i.lastSeen.slice(11, 16), i.status]);
  };
  const two = [
    ["09:55", "09:56", "recovered"],
    ["11:40", "11:41", "recovered"],
  ];
  assert.deepEqual(await status({ written: 0, consumed: 0, backlog: 0 }), two);
  // The provider sends no row at all for such a minute.
  assert.deepEqual(await status({ silent: true }), two);
  const minute = (n: number) => (n === 5 ? { deadLettered: 1 } : n > 5 ? { silent: true } : {});
  const { packets } = await investigate({ ...SCENARIOS.revived, minute });
  assert.equal(find(packets, "queue_dead_letters").report.incident.status, "unverified");
});

/** Zero dead letters while nothing is finished, next to what was waiting. */
void test("only a queue with nothing to do is idle", () => {
  const state = (written: (number | null)[], backlog: (number | null)[], reason = "no_rows") => {
    const all = [
      ...run([5, 5, 0, null, 0]),
      ...run([3, 3, 3, null, 3], { kind: "queue.consumed" }),
      ...run([3, 3, 3, ...written, 3], { kind: "queue.written" }),
      ...run([0, 0, 0, ...backlog, 0], { kind: "queue.backlog", unit: "messages" }),
    ].map((s) => (s.value === null ? { ...s, coverage: { state: "none", reason } } : s) as Signal);
    const idle = {
      activity: "queue.consumed",
      demand: ["queue.written", "queue.backlog"],
    } as const;
    return seen(all, idle)[0]?.[2];
  };
  assert.equal(state([null], [null]), "recovered");
  assert.equal(state([0], [0]), "recovered");
  assert.equal(state([6], [0]), "open");
  assert.equal(state([0], [10]), "open");
  assert.equal(state([null], [null], "denied"), "open");
});

void test("a stopped consumer interrupts a recovery and is an incident itself", async () => {
  const minute = (n: number) => {
    if (n >= 10 && n < 15) return { deadLettered: 1 };
    return n >= 17 && n < 77 ? { consumed: 0, lagMs: 0, backlog: 6 * (n - 16) } : {};
  };
  const p = stage({ ...SCENARIOS.revived, minute });
  const [before, after] = await followOn(p, [0, 78], [78, 90]);
  const statusOf = (list: typeof before, id: string) => list?.find((i) => i.condition === id);
  // One good minute after the outage is not enough. Three are.
  assert.equal(statusOf(before, "queue_dead_letters")?.status, "open");
  assert.equal(statusOf(before, "queue_stalled")?.status, "open");
  assert.equal(statusOf(after, "queue_dead_letters")?.status, "recovered");
  assert.equal(statusOf(after, "queue_stalled")?.status, "recovered");
});

void test("idle minutes do not hide a delay", async () => {
  for (const idle of [{ silent: true }, { written: 0, consumed: 0, lagMs: 0, backlog: 0 }]) {
    const minute = (n: number) => (n % 2 === 0 ? { lagMs: 90_000 } : idle);
    const { packets } = await investigate({ ...SCENARIOS.revived, minute });
    assert.equal(find(packets, "queue_delay").report.incident.firstSeen, WINDOW.start);
  }
});

void test("the same alias in two scopes is two resources", async () => {
  const p = stage({ ...SCENARIOS.revived, minute: (n) => (n >= 30 ? { deadLettered: 1 } : {}) });
  const incidents = p.incidents;
  const mine = (await followOn(p, [0, 60]))[0]?.[0];
  assert.ok(mine);
  const signals = run([5, 5]);
  const [main, side] = ["main", "side"].map((scope) => detect(scope, signals, NOW, [rule])[0]);
  assert.ok(main && side);
  assert.notEqual(main.incident.fingerprint, side.incident.fingerprint);
  // A quiet queue of the other scope neither ends nor replaces it.
  incidents.history(context(), "side").add({
    ...{ window: WINDOW, changes: [], unread: [] },
    signals: run([0, 0, 0], { scopeAlias: "previews" }),
  });
  const again = (await followOn(p, [50, 70]))[0]?.[0];
  assert.equal(again?.fingerprint, mine.fingerprint);
  assert.notEqual(again.status, "recovered");
});

void test("a reference still works after an earlier start was found", async () => {
  const p = stage({
    ...SCENARIOS.revived,
    minute: (n) => (n >= 20 && n < 80 ? { deadLettered: 1 } : {}),
  });
  const [late, early] = await followOn(p, [40, 60], [0, 60]);
  const [old, now] = [late?.[0]?.fingerprint, early?.[0]?.fingerprint];
  assert.ok(old && now);
  assert.notEqual(old, now);
  await followOn(p, [60, 120]);
  for (const incidentRef of [old, now]) {
    const { data } = await inspectIncident(p, context(), { incidentRef });
    assert.equal(data?.report.incident.fingerprint, now);
    assert.equal(data.report.incident.status, "recovered");
  }
});

void test("old readings are forgotten, except those of an incident that goes on", async () => {
  const history = new History();
  const aliases = new Set(["previews"]);
  const signals = run([0, 0, 0, 5, 5, 5], { scopeAlias: "previews" });
  const [first, last] = [signals[0], signals.at(-1)];
  assert.ok(first && last);
  const window = { start: first.windowStart, end: last.windowEnd };
  history.add({ window, signals, changes: [], unread: [] });
  const later = windowOf(Date.parse(window.end) + 20 * 60 * MIN, NOW + 48 * 60 * MIN);
  const all = detect("main", history.signals(aliases), NOW, [rule]);
  history.trim(later, all);
  assert.equal(history.signals(aliases).length, 3);
  history.trim(later, []);
  assert.equal(history.signals(aliases).length, 0);
});

void test("a later reading replaces an earlier one unless it saw less", () => {
  const aliases = new Set(["previews"]);
  const signalOf = (value: number | null, minute: number, more: Partial<Signal> = {}) => {
    const [signal] = run([value], { scopeAlias: "previews" });
    assert.ok(signal);
    return {
      ...signal,
      observedAt: new Date(NOW - 60 * MIN + minute * MIN).toISOString(),
      ...more,
    };
  };
  const valuesAfter = (...signals: Signal[]) => {
    const history = new History();
    for (const signal of signals) {
      const window = { start: signal.windowStart, end: signal.windowEnd };
      history.add({ window, signals: [signal], changes: [], unread: [] });
    }
    return history.signals(aliases).map((s) => s.value);
  };
  const cut = { coverage: { state: "partial", reason: "truncated" } } as const;
  assert.deepEqual(valuesAfter(signalOf(5, 1), signalOf(6, 2)), [6]);
  assert.deepEqual(valuesAfter(signalOf(5, 1), signalOf(2, 2, cut)), [5]);
  assert.deepEqual(valuesAfter(signalOf(5, 1), signalOf(null, 2)), [5]);
  assert.deepEqual(valuesAfter(signalOf(2, 1, cut), signalOf(5, 2)), [5]);
  // Log pages without lines cover an hour. Lines that arrive later replace that hole.
  const history = new History();
  const hour = signalOf(null, 1);
  const wide = {
    ...hour,
    windowEnd: new Date(Date.parse(hour.windowStart) + 60 * MIN).toISOString(),
  };
  const window = { start: wide.windowStart, end: wide.windowEnd };
  history.add({ window, signals: [wide], changes: [], unread: [] });
  history.add({ window, signals: [signalOf(5, 2)], changes: [], unread: [] });
  assert.deepEqual(
    history.signals(aliases).map((s) => s.value),
    [5],
  );
});

void test("an incident still names the one before it when those readings are gone", () => {
  const history = new History();
  const aliases = new Set(["previews"]);
  const add = (values: number[], hours: number) => {
    const now = NOW + hours * 60 * MIN;
    const observedAt = new Date(now).toISOString();
    const signals = run(values, { scopeAlias: "previews", observedAt }, now - 60 * MIN);
    const [first, last] = [signals[0], signals.at(-1)];
    assert.ok(first && last);
    const window = { start: first.windowStart, end: last.windowEnd };
    history.add({ window, signals, changes: [], unread: [] });
    const all = detect("main", history.signals(aliases), now, [rule]);
    const linked = all.map((d) => history.link(d));
    history.trim(window, linked);
    return linked.map((d) => d.incident);
  };
  const [first] = add([5, 5, 0, 0], 0);
  assert.equal(first?.status, "recovered");
  add([0, 0], 20);
  assert.equal(history.signals(aliases).length, 2);
  assert.equal(add([5, 5], 21)[0]?.revivedFrom, first.fingerprint);
});

void test("a history over its limit drops the oldest readings and says so", () => {
  const history = new History();
  const aliases = new Set(["previews"]);
  const signals = run(new Array<number>(50_003).fill(5), { scopeAlias: "previews" });
  const [first, last] = [signals[0], signals.at(-1)];
  assert.ok(first && last);
  const window = { start: first.windowStart, end: last.windowEnd };
  history.add({ window, signals, changes: [], unread: [] });
  const [detected] = detect("main", signals.slice(0, 3), NOW + 1e10, [rule]);
  assert.ok(detected);
  assert.deepEqual(history.view(detected, aliases).gaps, []);
  history.trim(window, [detected]);
  assert.equal(history.signals(aliases).length, 50_000);
  assert.ok(!history.signals(aliases).some((s) => s.windowStart === first.windowStart));
  assert.deepEqual(history.view(detected, aliases).gaps, ["history: truncated"]);
});

void test("a stopped consumer is noticed on a quiet queue too", async () => {
  // One message every third minute, and no row about work in the minutes between.
  const minute = (n: number) =>
    n < 10
      ? {}
      : { written: n % 3 === 0 ? 1 : 0, consumed: 0, lagMs: 0, backlog: 1 + Math.floor(n / 3) };
  const { packets } = await investigate({ ...SCENARIOS.revived, minute });
  const { incident } = find(packets, "queue_stalled").report;
  assert.equal(incident.firstSeen.slice(11, 16), "10:02");
  assert.equal(incident.hypotheses[0]?.id, "consumer_stopped");
  // Messages that wait without any row about work prove nothing by themselves.
  const silent = (n: number) => (n < 10 ? {} : { written: 0, consumed: 0, lagMs: 0, backlog: 9 });
  const quiet = await investigate({ ...SCENARIOS.revived, minute: silent });
  assert.equal(quiet.packets.length, 0);
  assert.ok(quiet.outcome.provenance.coverage.missing.includes("queue.consumed: no_rows"));
});

void test("a healthy queue with little to do is not stopped", async () => {
  for (const every of [2, 10, 20]) {
    for (const empty of [0, null]) {
      const p = stage({
        ...SCENARIOS.revived,
        minute: (n) => ({
          ...{ written: n % every === 0 ? 1 : 0, consumed: n % every === 1 ? 1 : 0 },
          ...{ lagMs: 2000, backlog: n % every === 0 ? 1 : (empty ?? -1) },
        }),
      });
      const [incidents] = await followOn(p, [0, 120]);
      assert.deepEqual(incidents, [], `${every} ${empty}`);
    }
  }
});

void test("two slow minutes far apart are not one delay", async () => {
  const delays = async (apart: number) => {
    const minute = (n: number) =>
      n === 20 || n === 20 + apart ? { lagMs: 90_000 } : { silent: true };
    const { packets } = await investigate({ ...SCENARIOS.revived, minute });
    return incidentsOf(packets).filter((i) => i.condition === "queue_delay").length;
  };
  // The 90 s that the second message had waited do not count.
  assert.deepEqual([await delays(12), await delays(13), await delays(50)], [1, 0, 0]);
});

const opened = async (minute: Scenario["minute"]) => {
  const { packets } = await investigate({ ...SCENARIOS.revived, minute });
  return incidentsOf(packets);
};
const conditions = async (minute: Scenario["minute"]) =>
  (await opened(minute)).map((i) => `${i.condition} ${i.status}`).sort();

void test("a backlog that keeps growing is noticed although some messages are finished", async () => {
  for (const every of [2, 3, 4, 5]) {
    for (const lagMs of [2000, 3_600_000]) {
      const growing = await opened((n) =>
        n < 20
          ? { written: 1, consumed: 1, lagMs: 2000, backlog: 0 }
          : { written: 60, consumed: n % every === 0 ? 1 : 0, lagMs, backlog: 60 * (n - 19) },
      );
      const found = growing.find((i) => i.condition === "queue_growing");
      assert.deepEqual([found?.status, found?.firstSeen.slice(11, 16)], ["open", "10:10"]);
      const isLate = growing.some((i) => i.condition === "queue_delay");
      assert.equal(isLate, lagMs > 60_000, `every ${every}`);
    }
  }
  const slow = (n: number) => ({ written: 60, consumed: 5, lagMs: 50_000, backlog: 55 * n });
  assert.deepEqual(await conditions(slow), ["queue_growing open"]);
  const small = (n: number) => ({
    ...{ written: 1, consumed: n % 4 === 0 ? 1 : 0, lagMs: 2000 },
    backlog: n - Math.floor(n / 4),
  });
  assert.deepEqual(await conditions(small), ["queue_growing open"]);
});

void test("one message now and then ends no stall while more and more wait", async () => {
  const minute = (until: number) => (n: number) => {
    if (n < 10) return {};
    const working = n >= 40;
    const backlog = n < until ? 10 * (n - 9) : Math.max(0, 10 * (until - 9) - 100 * (n - until));
    return { written: 10, consumed: working ? (n < until ? 1 : 110) : 0, lagMs: 2000, backlog };
  };
  const still = await conditions(minute(1000));
  assert.equal(still.length, 2);
  assert.ok(still.every((one) => !one.endsWith("recovered")));
  assert.deepEqual(await conditions(minute(60)), [
    "queue_growing recovered",
    "queue_stalled recovered",
  ]);
});

void test("a queue that keeps up is not growing", async () => {
  const work = { written: 60, consumed: 60, lagMs: 2000 };
  const healthy: Record<string, Scenario["minute"]> = {
    level: () => ({ ...work, backlog: 500 }),
    wavering: (n) => ({ ...work, backlog: 50 + 40 * (n % 3) }),
    "in batches": (n) => ({ ...work, backlog: 60 * (n % 8) }),
    "one burst": (n) => ({ ...work, backlog: n < 20 ? 0 : Math.max(0, 3000 - 60 * (n - 20)) }),
    // Uneven traffic moves the backlog up for a while.
    "a busy half hour": (n) => ({
      ...{ ...work, written: n >= 40 && n < 70 ? 75 : 60 },
      backlog: n < 40 ? 5 : Math.max(5, n < 70 ? 5 + 15 * (n - 40) : 455 - 20 * (n - 70)),
    }),
    "a little more": (n) => ({ ...work, backlog: n < 60 ? 2 : 6 }),
  };
  for (const [name, minute] of Object.entries(healthy)) {
    assert.deepEqual(await conditions(minute), [], name);
  }
});

void test("minutes without a row for the backlog do not hide a full stop", async () => {
  const minute = (n: number) =>
    n < 10 ? {} : { written: 6, consumed: 0, lagMs: 0, backlog: n % 2 === 0 ? 6 * (n - 9) : -1 };
  const found = await opened(minute);
  assert.deepEqual(found.map((i) => i.condition).sort(), ["queue_growing", "queue_stalled"]);
});

void test("a quiet queue whose every message is late is delayed", async () => {
  const minute = (n: number) =>
    n % 12 === 0
      ? { written: 1, consumed: 0, lagMs: 0, backlog: 1 }
      : n % 12 === 10
        ? { written: 0, consumed: 1, lagMs: 600_000, backlog: -1 }
        : { silent: true };
  assert.ok((await opened(minute)).some((i) => i.condition === "queue_delay"));
});

void test("a missing backlog is unknown while less is finished than arrives", async () => {
  const minute = (finished: number) => (n: number) => {
    if (n < 30) return { written: 1, consumed: 1, lagMs: 2000, backlog: 0 };
    return n < 50
      ? { written: 60, consumed: 0, lagMs: 0, backlog: 60 * (n - 29) }
      : { written: 60, consumed: finished, lagMs: 2000, backlog: -1 };
  };
  for (const finished of [0, 1, 59]) {
    const found = await conditions(minute(finished));
    // Finished messages show that the consumer runs, but not that the queue recovers.
    const stalled = finished === 0 ? "unverified" : "open";
    assert.deepEqual(found, ["queue_growing unverified", `queue_stalled ${stalled}`]);
  }
  const over = await conditions(minute(60));
  assert.deepEqual(over, ["queue_growing recovered", "queue_stalled recovered"]);
  // A row every second minute is enough to see the rise.
  const sparse = (n: number) => ({
    written: 60,
    consumed: 3,
    lagMs: 2000,
    backlog: n % 2 === 0 ? 57 * n : -1,
  });
  assert.equal((await opened(sparse))[0]?.condition, "queue_growing");
});

void test("growth ends when the queue keeps up again, also with an old backlog", async () => {
  const minute = (finished: number, noise: number) => (n: number) => {
    const backlog = n < 60 ? 55 * n : 3300 - (finished - 60) * (n - 60) + noise * (n % 3);
    return { written: 60, consumed: n < 60 ? 5 : finished, lagMs: 2000, backlog };
  };
  assert.deepEqual(await conditions(minute(60, 0)), ["queue_growing recovered"]);
  assert.deepEqual(await conditions(minute(62, 30)), ["queue_growing recovered"]);
  // It still falls behind.
  assert.deepEqual(await conditions(minute(55, 0)), ["queue_growing open"]);
});

void test("a lost row for arrivals ends no incident", async () => {
  // Written below zero stands for a lost row here too: 60 arrive and 55 are finished.
  const minute = (lost: (n: number) => boolean, dip: number, both: boolean) => (n: number) =>
    n < 60
      ? { written: 60, consumed: 5, lagMs: 2000, backlog: 55 * n }
      : {
          ...{ consumed: 55, lagMs: 2000 },
          ...{
            written: lost(n) ? -1 : 60,
            backlog: both && lost(n) ? -1 : 3300 + 5 * (n - 60) - (n % 15 === 0 ? dip : 0),
          },
        };
  for (const lost of [
    (n: number) => n >= 80 && n < 82,
    (n: number) => n >= 80 && n < 90,
    (n: number) => n % 3 === 1,
    (n: number) => n % 15 === 5 || n % 15 === 6,
    (n: number) => (n * 7919) % 10 < 4,
  ]) {
    for (const dip of [0, 60]) {
      for (const both of [true, false]) {
        const found = await conditions(minute(lost, dip, both));
        assert.ok(!found.includes("queue_growing recovered"));
      }
    }
  }
});

void test("finished messages without any reported arrival or backlog end no stall", async () => {
  const minute = (n: number) =>
    n < 40
      ? { written: 60, consumed: 0, lagMs: 0, backlog: 60 * (n + 1) }
      : { written: 0, consumed: 1, lagMs: 2000, backlog: -1 };
  const found = await conditions(minute);
  assert.deepEqual(found, ["queue_growing unverified", "queue_stalled open"]);
});

void test("a few messages that wait on a quiet queue are no growing backlog", async () => {
  const minute = (n: number) => {
    const waiting = Math.floor((n % 28) / 2);
    const isEmptied = n % 28 === 27;
    const row = { written: n % 2, consumed: isEmptied ? waiting + 1 : 0 };
    return { ...row, lagMs: isEmptied ? 2000 : 0, backlog: isEmptied ? 0 : waiting };
  };
  assert.ok(!(await opened(minute)).some((i) => i.condition === "queue_growing"));
});

void test("growth also ends when messages arrive in lumps", async () => {
  const minute =
    (lump: number, finished: number, old: number, every = 5) =>
    (n: number) => {
      if (n < 45) return { written: 60, consumed: 5, lagMs: 2000, backlog: 55 * (n + 1) };
      const waiting = old + Math.max(0, lump - finished * ((n % every) + 1));
      const written = n % every === 0 ? lump : 0;
      const consumed = Math.min(finished, old + lump - finished * (n % every));
      return { written, consumed, lagMs: 2000, backlog: waiting === 0 ? -1 : waiting };
    };
  assert.deepEqual(await conditions(minute(300, 60, 2475)), ["queue_growing recovered"]);
  assert.deepEqual(await conditions(minute(1000, 250, 0)), ["queue_growing recovered"]);
  // The same with the average of each minute, which is what the provider reports.
  const average = (every: number) => (n: number) => {
    const at = minute(60 * every, 60, 2475, every);
    const [now, before] = [at(n), at(Math.max(0, n - 1))];
    return { ...now, backlog: (now.backlog + before.backlog) / 2 };
  };
  for (const every of [3, 5, 7, 15]) {
    assert.deepEqual(await conditions(average(every)), ["queue_growing recovered"]);
  }
});

void test("a report with many incidents stays small and names what it leaves out", async () => {
  const p = stage({
    ...SCENARIOS.revived,
    minute: (n) => (n % 20 < 14 ? { deadLettered: 1, lagMs: 90_000, errors: 50 } : {}),
  });
  const outcome = await createIncidentReport(p, context(), query);
  checkPackets(JSON.parse(JSON.stringify(outcome)));
  assert.ok(outcome.data);
  const { packets, leftOut: left } = outcome.data;
  assert.ok(Buffer.byteLength(JSON.stringify(outcome)) < 256 * 1024);
  assert.ok(outcome.provenance.coverage.missing.includes("older incidents: left out"));
  assert.ok(packets.length > 0 && left.length > 0, `${packets.length} ${left.length}`);
  assert.equal(outcome.status, "partial");
  // As many as fit into 200 KiB and not one more.
  const size = (list: readonly IncidentPacket[]) =>
    list.reduce((sum, packet) => sum + Buffer.byteLength(JSON.stringify(packet)), 0);
  const next = await inspectIncident(p, context(), { incidentRef: left.at(-1) });
  assert.ok(next.data);
  assert.ok(size(packets) <= 200 * 1024);
  assert.ok(size([next.data, ...packets]) > 200 * 1024);
  // The newest are kept, and the others can still be read.
  for (const incidentRef of left) {
    const one = await inspectIncident(p, context(), { incidentRef });
    assert.ok(one.data);
    const { firstSeen } = one.data.report.incident;
    assert.ok(packets.every((packet) => packet.report.incident.firstSeen >= firstSeen));
  }
});

void test("a long incident names its first and last signals", () => {
  const signals = run(
    Array.from({ length: 1200 }, () => 5),
    { observedAt: new Date(NOW + 1200 * MIN).toISOString() },
  );
  const [found] = detect("main", signals, NOW + 1200 * MIN, [rule]);
  assert.ok(found);
  assert.deepEqual([found.incident.signals.length, found.evidence.length], [1000, 1200]);
  const at = (n: number) => signalDigest(signals[n] as (typeof signals)[number]);
  assert.deepEqual(
    [0, 99, 100, 999].map((n) => found.incident.signals[n]),
    [0, 99, 300, 1199].map(at),
  );
  const report = buildReport({
    ...{ detected: found, all: [found], signals, changes: [], gaps: [] },
    correlation: DEFAULT_CORRELATION,
  });
  assert.ok(report.missing.includes("signals: 200 not named"));
});

void test("the largest report fits, and says what it does not list", () => {
  const long = (n: number) => `${"r".repeat(59)}${String(n).padStart(4, "0")}`;
  const now = NOW + 1200 * MIN;
  const signals = run(
    Array.from({ length: 1200 }, () => 123_456_789),
    { observedAt: new Date(now).toISOString(), scopeAlias: long(0) },
  );
  const [found] = detect(long(1), signals, now, [rule]);
  assert.ok(found);
  const { project, environment, firstSeen } = found.incident;
  const changes = Array.from({ length: 300 }, (_, n) =>
    parseChange({
      ...{ version: 1, project, environment, kind: "deployment", alias: long(n) },
      ...{ revision: "a".repeat(40), at: new Date(Date.parse(firstSeen) - n * MIN).toISOString() },
      ...{ status: "succeeded", log: "unavailable", receiptRef: `sha256:${"b".repeat(64)}` },
      evidenceClass: "synthetic",
    }),
  );
  const others = Array.from({ length: 300 }, (_, n) => ({
    ...found,
    incident: {
      ...found.incident,
      fingerprint: `sha256:${String(n).padStart(64, "0")}` as const,
    },
  }));
  const gaps = Array.from({ length: 300 }, (_, n) => `logs ${long(n)}: deadline_exceeded`);
  const conditions = CANDIDATES.flatMap((one) => (one.conditions === "any" ? [] : one.conditions));
  for (const condition of new Set(conditions)) {
    const incident = { ...found.incident, condition };
    const detected = {
      ...found,
      incident: { ...incident, fingerprint: incidentFingerprint(incident) },
    };
    const report = buildReport({
      ...{ detected, all: [detected, ...others], signals, changes, gaps },
      correlation: DEFAULT_CORRELATION,
    });
    const packet = { report, draft: draftIssue(report) };
    checkPacketData(JSON.parse(JSON.stringify(packet)));
    const size = Buffer.byteLength(JSON.stringify(packet));
    assert.ok(size < 200 * 1024, `${size}`);
    assert.deepEqual(report.missing.slice(-5), [
      ...["gaps: 250 more", "timeline: 1440 more", "related: 250 more"],
      ...["concurrent: 250 more", "signals: 200 not named"],
    ]);
    // The nearest to the onset.
    assert.equal(report.related[0]?.change.alias, long(0));
    assert.equal(report.related.at(-1)?.change.alias, long(49));
  }
});
