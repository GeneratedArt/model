import assert from "node:assert/strict";
import { test } from "node:test";
import { compileSchema } from "@generatedart/cloudflare";
import { windowOf, type Signal } from "@generatedart/cloudflare/signals/contracts";
import {
  buildReport,
  CANDIDATES,
  createIncidentReport,
  DEFAULT_CORRELATION,
  detect,
  draftIssue,
  inspectIncident,
  noteFromModel,
  PACKET_OUTCOME_SCHEMA,
  PACKETS_OUTCOME_SCHEMA,
  type DetectionRule,
  type IncidentPacket,
} from "@generatedart/cloudflare/signals/incidents";
import { context, MIN, NOW, receipt, run } from "../contracts/provider.ts";
import { SCENARIOS, stage, TIMEOUT, WINDOW, type Scenario } from "./scenarios.ts";

const query = { scopeAlias: "main", window: WINDOW };
const checkPackets = compileSchema(PACKETS_OUTCOME_SCHEMA, "malformed_response");
const checkPacket = compileSchema(PACKET_OUTCOME_SCHEMA, "malformed_response");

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

void test("an incident is found again by its own project only", async () => {
  const { p, packets } = await investigate(SCENARIOS.previewTimeout);
  const [packet] = packets;
  assert.ok(packet);
  const args = { incidentRef: packet.report.incident.fingerprint };
  const found = await inspectIncident(p, context(), args);
  checkPacket(JSON.parse(JSON.stringify(found)));
  assert.deepEqual(found.data, packet);
  const unknown = { incidentRef: `sha256:${"0".repeat(64)}` };
  const nothing = await inspectIncident(p, context(), unknown);
  for (const other of [{ projectKey: "borealis" }, { environment: "production" as const }]) {
    const outcome = await inspectIncident(p, context(other), args);
    // The same answer as for an incident that never was.
    assert.deepEqual([outcome.data, outcome.error], [null, nothing.error]);
  }
  assert.equal(nothing.error?.code, "not_found");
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
  ...{ id: "test_rule", kind: "queue.dead_lettered", per: null, activity: null, minEvents: 0 },
  ...{ open: 5, close: 2, openAfter: 2, closeAfter: 2, maxAgeMs: 60 * MIN, contiguous: true },
};
const seen = (signals: Signal[], one: Partial<DetectionRule> = {}, now = NOW) =>
  detect(signals, now, [{ ...rule, ...one }]).map(({ incident: i }) => [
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
  const once = detect(signals, NOW, [rule]);
  assert.deepEqual(detect([...signals, ...signals].reverse(), NOW, [rule]), once);
  const more = [...signals, ...run([7, 7], { scopeAlias: "other" })];
  const both = detect(more, NOW, [rule]);
  assert.equal(both.length, 2);
  assert.ok(both.some((d) => d.incident.fingerprint === once[0]?.incident.fingerprint));
  // A longer history of the same incident keeps its name.
  const longer = detect(run([5, 6, 7, 8, 0, 0]), NOW, [rule]);
  assert.equal(longer[0]?.incident.fingerprint, once[0]?.incident.fingerprint);
});

void test("a rule that could flap or never close is refused", () => {
  for (const bad of [{ close: 5 }, { openAfter: 0 }, { closeAfter: 0.5 }, { maxAgeMs: 0 }]) {
    assert.throws(() => seen([], bad), /not usable/);
  }
});

void test("a report refuses evidence of another project", () => {
  const signals = run([5, 6]);
  const all = detect(signals, NOW, [rule]);
  const [detected] = all;
  assert.ok(detected);
  const input = {
    detected,
    all,
    signals,
    changes: [],
    unread: [],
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
  const all = detect(signals, NOW, [{ ...rule, id: "queue_delay" }]);
  const [detected] = all;
  assert.ok(detected);
  const input = { detected, all, signals, changes: [], unread: [] };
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
  const real = detect(run([5, 6], { evidenceClass }), NOW, [rule])[0]?.incident;
  assert.equal(real?.evidenceClass, "observed");
  const mixed = [...run([5], { evidenceClass }), ...run([5, 6]).slice(1)];
  assert.equal(detect(mixed, NOW, [rule])[0]?.incident.evidenceClass, "synthetic");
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
async function follow(scenario: Scenario, ...windows: (readonly [from: number, to: number])[]) {
  const p = stage(scenario);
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
