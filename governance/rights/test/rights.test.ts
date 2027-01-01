import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  applyEvent,
  decide,
  decisionProblems,
  graphProblems,
  isCurrent,
  RIGHTS_PURPOSES,
  retention,
  RightsGraphError,
  sweepIndex,
} from "../src/index.ts";
import type {
  EligibilityRequest,
  Grant,
  Outcome,
  Purpose,
  RightsEvent,
  RightsGraph,
} from "../src/index.ts";

const read = (p: string): unknown => JSON.parse(readFileSync(new URL(p, import.meta.url), "utf8"));
const gallery = () => read("../fixtures/synthetic-gallery.graph.json") as RightsGraph;
const { cases } = read("../fixtures/decisions.json") as {
  cases: (EligibilityRequest & { name: string; expect: { outcome: Outcome; code: string } })[];
};
const DISPLAY = {
  subject: "out-lattice",
  purpose: "display",
  at: "2026-03-01T00:00:00.000Z",
} as const;
const MARCH = "2026-03-01T00:00:00.000Z",
  APRIL = "2026-04-01T00:00:00.000Z";
const event = (over: Partial<RightsEvent>): RightsEvent => ({
  id: "ev-1",
  kind: "withdraw",
  target: { type: "grant", id: "g-font" },
  at: MARCH,
  actor: "holder:f",
  reason: "rights-holder-request",
  ...over,
});
const outcome = (g: RightsGraph, subject: string, purpose: Purpose, at = MARCH) =>
  decide(g, { subject, purpose, at }).outcome;

for (const c of cases) {
  test(`case: ${c.name}`, () => {
    const d = decide(gallery(), c);
    assert.equal(d.outcome, c.expect.outcome);
    assert.ok(
      d.reasons.some((r) => r.code === c.expect.code),
      JSON.stringify(d.reasons),
    );
  });
}

test("decisions match their published schema", () => {
  for (const c of cases) assert.deepEqual(decisionProblems(decide(gallery(), c)), []);
  assert.deepEqual(decisionProblems(decide(null, DISPLAY)), []);
});

test("an eligible decision carries every obligation from the closure", () => {
  const d = decide(gallery(), { subject: "out-lattice", purpose: "commercial", at: MARCH });
  assert.deepEqual(d.obligations.map((o) => `${o.node}:${o.kind}`).sort(), [
    "font-synth:attribution",
    "lib-p5:condition",
    "out-lattice:ai-disclosure",
    "platform:condition",
    "src-lattice:attribution",
  ]);
});

test("invalid input never grants and never throws", () => {
  const g = gallery();
  const bad: unknown[] = [
    null,
    7,
    {},
    { ...g, schemaVersion: "rights-graph/2" },
    { ...g, extra: 1 },
    { ...g, edges: [...g.edges, { from: "out-lattice", to: "ghost", relation: "uses" }] },
    { ...g, nodes: [...g.nodes, g.nodes[0]] },
    { ...g, grants: g.grants.map((x) => ({ ...x, expiresAt: "2026-02-31T00:00:00.000Z" })) },
  ];
  for (const b of bad) {
    const d = decide(b, { subject: "out-lattice", purpose: "display", at: MARCH });
    assert.equal(d.outcome, "pending_review");
    assert.equal(d.reasons[0]?.code, "INVALID_GRAPH");
  }
  assert.equal(decide(g, null as unknown as EligibilityRequest).outcome, "pending_review");
  assert.equal(
    decide(g, { subject: "out-lattice", purpose: "resale" as Purpose, at: MARCH }).reasons[0]?.code,
    "UNKNOWN_PURPOSE",
  );
  assert.equal(
    decide(g, { subject: "out-lattice", purpose: "display", at: "yesterday" }).reasons[0]?.code,
    "INVALID_TIME",
  );
});

test("the recorder of a grant cannot verify it", () => {
  const g = gallery();
  g.grants.find((x) => x.id === "g-font")!.evidence[0]!.verifiedBy = "recorder:a";
  assert.equal(outcome(g, "font-synth", "display"), "pending_review");
});

test("a withdrawn font blocks affected outputs and purges retrieval entries", () => {
  const before = gallery();
  const { graph, receipt } = applyEvent(before, event({}));
  assert.equal(before.events.length, 0);
  assert.equal(outcome(graph, "out-lattice", "display"), "denied");
  assert.equal(outcome(graph, "platform", "display"), "eligible");
  assert.deepEqual([...new Set(receipt.changes.map((c) => c.node))].sort(), [
    "font-synth",
    "out-lattice",
    "out-mixed",
    "out-print",
    "out-show",
    "src-lattice",
  ]);
  assert.deepEqual(receipt.notRecallable, ["out-lattice"]);

  const entries = [
    { entryId: "chunk-font", nodes: ["font-synth"], text: "secret" },
    { entryId: "chunk-out", nodes: ["platform", "out-lattice"], text: "secret" },
    { entryId: "chunk-platform", nodes: ["platform"], text: "fine" },
    { entryId: "chunk-unknown", nodes: ["src-unknown"], text: "?" },
    { entryId: "chunk-no-source", nodes: [], text: "?" },
  ];
  assert.equal(sweepIndex(before, entries, MARCH).markers.length, 0);
  const swept = sweepIndex(graph, entries, MARCH);
  assert.deepEqual(
    swept.kept.map((e) => e.entryId),
    ["chunk-platform"],
  );
  assert.deepEqual(
    swept.suspended.map((e) => e.entryId),
    ["chunk-unknown", "chunk-no-source"],
  );
  assert.equal(swept.markers.length, 2);
  assert.doesNotMatch(JSON.stringify(swept.markers), /secret|chunk|font/);
});

test("history is preserved: a decision before the withdrawal still evaluates as it did", () => {
  const { graph } = applyEvent(gallery(), event({ at: APRIL }));
  assert.equal(outcome(graph, "out-lattice", "display", MARCH), "eligible");
  assert.equal(outcome(graph, "out-lattice", "display", APRIL), "denied");
  assert.equal(
    decide(graph, { subject: "out-lattice", purpose: "display", at: MARCH }).validUntil,
    APRIL,
  );
});

test("disputes hold, resolution releases, withdrawal is final", () => {
  const disputed = applyEvent(
    gallery(),
    event({
      kind: "dispute",
      target: { type: "node", id: "src-lattice" },
      reason: "ownership-dispute",
    }),
  ).graph;
  assert.equal(outcome(disputed, "out-lattice", "display"), "pending_review");
  const resolve = event({
    id: "ev-2",
    kind: "resolve",
    target: { type: "event", id: "ev-1" },
    at: APRIL,
    actor: "reviewer:b",
    reason: "resolved-in-favour",
    evidenceDigest: `sha256:${"b".repeat(64)}`,
  });
  assert.throws(() => applyEvent(disputed, { ...resolve, actor: "holder:f" }), RightsGraphError);
  assert.throws(
    () => applyEvent(disputed, { ...resolve, evidenceDigest: "none" }),
    RightsGraphError,
  );
  const settled = applyEvent(disputed, resolve).graph;
  assert.equal(outcome(settled, "out-lattice", "display", MARCH), "pending_review");
  assert.equal(outcome(settled, "out-lattice", "display", APRIL), "eligible");
  const withdrawn = applyEvent(gallery(), event({})).graph;
  assert.throws(() => applyEvent(withdrawn, resolve), /new grant/);
  for (const kind of ["takedown", "quarantine"] as const) {
    assert.equal(
      outcome(
        applyEvent(gallery(), event({ kind, target: { type: "node", id: "lib-p5" } })).graph,
        "out-lattice",
        "display",
      ),
      "denied",
    );
  }
});

test("a stored decision goes stale when the graph or the clock moves", () => {
  const g = gallery();
  const use = {
    subject: "out-show",
    purpose: "exhibit",
    at: MARCH,
    context: { venue: "venue-1" },
  } as const;
  const d = decide(g, use);
  assert.equal(d.validUntil, "2026-06-01T00:00:00.000Z");
  assert.ok(isCurrent(d, g, { ...use, at: APRIL }));
  assert.ok(!isCurrent(d, g, { ...use, at: "2026-06-01T00:00:00.000Z" }));
  assert.ok(!isCurrent(d, g, { ...use, at: "2026-02-01T00:00:00.000Z" }));
  assert.ok(!isCurrent(d, applyEvent(g, event({})).graph, { ...use, at: APRIL }));
});

test("a stored decision covers only the use that was asked about", () => {
  const g = gallery();
  const use = {
    subject: "out-print",
    purpose: "physical-reproduction",
    at: MARCH,
    context: { copies: 5, territory: "PT" },
  } as const;
  const d = decide(g, use);
  assert.deepEqual(d.context, { territory: "PT", venue: null, copies: 5 });
  assert.ok(isCurrent(d, g, use));
  const others: Partial<EligibilityRequest>[] = [
    { context: { copies: 5, territory: "GB" } },
    { context: { copies: 6, territory: "PT" } },
    { context: { copies: 5, territory: "PT", venue: "venue-1" } },
    { context: {} },
    { purpose: "display" },
    { subject: "out-lattice" },
  ];
  for (const other of others) assert.ok(!isCurrent(d, g, { ...use, ...other }));
});

test("a context that cannot be read is never taken as an answer", () => {
  const g = gallery();
  const use = { subject: "out-lattice", purpose: "index", at: MARCH } as const;
  const plain = decide(g, use);
  assert.equal(plain.outcome, "eligible");
  for (const context of [
    { venu: "venue-1" },
    { venue: 1 },
    { copies: "5" },
    { copies: -1 },
    { copies: 1.5 },
    { copies: NaN },
    null,
    "PT",
  ]) {
    const bad = { ...use, context } as unknown as EligibilityRequest;
    const d = decide(g, bad);
    assert.deepEqual([d.outcome, d.reasons[0]?.code], ["pending_review", "INVALID_CONTEXT"]);
    assert.ok(!isCurrent(plain, g, bad));
  }
  const old: Record<string, unknown> = { ...plain, schemaVersion: "eligibility-decision/1" };
  delete old["context"];
  assert.ok(!isCurrent(old as unknown as typeof plain, g, use));
  const nothing = undefined as unknown;
  assert.ok(!isCurrent(nothing as typeof plain, g, use));
  assert.ok(!isCurrent(plain, g, null as unknown as EligibilityRequest));
  assert.ok(!isCurrent(plain, g, { ...use, at: "later" }));
  const held = decide(g, { ...use, subject: "out-unknown" });
  assert.ok(!isCurrent(held, g, { ...use, subject: "out-unknown" }), "held is not permission");
  assert.ok(!isCurrent(plain, nothing as typeof g, use));
  assert.ok(!isCurrent(plain, g, nothing as EligibilityRequest));
});

test("only model weights are trained on something", () => {
  const g = gallery();
  g.edges.push({ from: "ds-open", to: "weights", relation: "trained-on" });
  assert.equal(graphProblems(g).length, 1);
  assert.equal(outcome(g, "weights", "commercial"), "pending_review");
});

test("nobody settles a dispute over their own grant", () => {
  for (const target of [
    { type: "grant", id: "g-font" },
    { type: "node", id: "font-synth" },
  ] as const) {
    const g = applyEvent(gallery(), event({ kind: "dispute", target })).graph;
    const { recordedBy } = g.grants.find((x) => x.id === "g-font")!;
    const settle = (actor: string) =>
      applyEvent(
        g,
        event({
          id: "ev-2",
          kind: "resolve",
          target: { type: "event", id: "ev-1" },
          at: APRIL,
          actor,
          evidenceDigest: `sha256:${"b".repeat(64)}`,
        }),
      );
    assert.throws(() => settle(recordedBy), /recorded the grant/);
    assert.doesNotThrow(() => settle("reviewer:elsewhere"));
  }
});

test("a graph with broken references or times is refused", () => {
  const resolve = event({
    id: "ev-2",
    kind: "resolve",
    target: { type: "event", id: "ev-1" },
    at: APRIL,
    actor: "reviewer:elsewhere",
    evidenceDigest: `sha256:${"b".repeat(64)}`,
  });
  const cases: [RegExp, (g: RightsGraph) => void][] = [
    [/names unknown node/, (g) => (g.grants[0]!.subject = "nobody")],
    [/permits and prohibits/, ({ grants: [x] }) => (x!.prohibits = x!.permits.slice(0, 1))],
    [/ends before it starts/, ({ grants: [x] }) => (x!.expiresAt = x!.validFrom)],
    [/impossible time/, (g) => g.events.push(event({ at: "2026-02-30T00:00:00.000Z" }))],
    [/names unknown node/, (g) => g.events.push(event({ target: { type: "node", id: "nobody" } }))],
    [
      /names unknown grant/,
      (g) => g.events.push(event({ target: { type: "grant", id: "nothing" } })),
    ],
    [/resolves unknown event/, (g) => g.events.push(resolve)],
    [
      /predates the event/,
      (g) =>
        g.events.push(event({ kind: "dispute" }), { ...resolve, at: "2025-01-01T00:00:00.000Z" }),
    ],
  ];
  for (const [rule, spoil] of cases) {
    const g = gallery();
    spoil(g);
    assert.match(graphProblems(g).join("; "), rule);
    assert.equal(outcome(g, "out-lattice", "display"), "pending_review");
  }
});

test("a grant recorded after a settlement reopens that dispute and nothing else", () => {
  const other = "reviewer:elsewhere";
  const settle = (g: RightsGraph, id: string, actor: string) =>
    applyEvent(
      g,
      event({
        id,
        kind: "resolve",
        target: { type: "event", id: "ev-1" },
        at: APRIL,
        actor,
        evidenceDigest: `sha256:${"b".repeat(64)}`,
      }),
    ).graph;
  const target = { type: "node", id: "font-synth" } as const;
  let g = settle(applyEvent(gallery(), event({ kind: "dispute", target })).graph, "ev-2", other);
  assert.equal(outcome(g, "font-synth", "display", APRIL), "eligible");
  const first = g.grants.find((x) => x.id === "g-font")!;
  g = { ...g, grants: [...g.grants, { ...first, id: "g-font-2", recordedBy: other }] };
  assert.deepEqual(graphProblems(g), []);
  assert.equal(outcome(g, "font-synth", "display", APRIL), "pending_review");
  assert.equal(outcome(g, "lib-p5", "display", APRIL), "eligible");
  g = settle(g, "ev-3", "reviewer:third");
  assert.equal(outcome(g, "font-synth", "display", APRIL), "eligible");
});

test("a takedown reopened by a later grant holds and deletes nothing", () => {
  const other = "reviewer:elsewhere";
  const target = { type: "node", id: "font-synth" } as const;
  let g = applyEvent(gallery(), event({ kind: "takedown", target })).graph;
  assert.equal(retention(g, "out-lattice", APRIL).action, "purge");
  const resolve = event({
    id: "ev-2",
    kind: "resolve",
    target: { type: "event", id: "ev-1" },
    at: APRIL,
    actor: other,
    evidenceDigest: `sha256:${"b".repeat(64)}`,
  });
  g = applyEvent(g, resolve).graph;
  assert.equal(outcome(g, "out-lattice", "display", APRIL), "eligible");
  const first = g.grants.find((x) => x.id === "g-font")!;
  g = { ...g, grants: [...g.grants, { ...first, id: "g-font-2", recordedBy: other }] };
  assert.equal(outcome(g, "out-lattice", "display", APRIL), "pending_review");
  assert.equal(retention(g, "out-lattice", APRIL).action, "hold");
  const swept = sweepIndex(g, [{ entryId: "x", nodes: ["out-lattice"] }], APRIL);
  assert.deepEqual([swept.suspended.length, swept.markers.length], [1, 0]);
});

test("copies under an ended grant with no retention rule need review", () => {
  const FEBRUARY = "2026-02-01T00:00:00.000Z";
  const ended = (daysAfterEnd: number | null, how: "withdraw" | "takedown" | "expiry") => {
    const g = gallery();
    const x = g.grants.find((grant) => grant.id === "g-font")!;
    x.retention = { ...x.retention, daysAfterEnd };
    if (how === "expiry") x.expiresAt = FEBRUARY;
    else g.events.push(event({ kind: how, target: { type: "grant", id: x.id }, at: FEBRUARY }));
    return g;
  };
  for (const how of ["withdraw", "takedown", "expiry"] as const) {
    const seen = (days: number | null) => retention(ended(days, how), "font-synth", APRIL);
    assert.deepEqual(seen(null), { action: "review", until: null }, how);
    assert.deepEqual(seen(0), { action: "purge", until: null }, how);
    assert.deepEqual(seen(365), { action: "retain", until: "2027-02-01T00:00:00.000Z" }, how);
  }
  // A second grant that states a date is enough until that date. After it, somebody must look.
  const both = ended(null, "expiry");
  const first = both.grants.find((x) => x.id === "g-font")!;
  both.grants.push({
    ...first,
    id: "g-font-2",
    retention: { ...first.retention, daysAfterEnd: 90 },
  });
  const until = "2026-05-02T00:00:00.000Z";
  assert.deepEqual(retention(both, "font-synth", APRIL), { action: "retain", until });
  assert.deepEqual(retention(both, "font-synth", until), { action: "review", until: null });
});

test("many settled events on one node are decided quickly", () => {
  const g = gallery();
  const first = g.grants.find((x) => x.id === "g-font")!;
  for (let i = 0; i < 2000; i++) {
    g.grants.push({ ...first, id: `more-${i}` });
    const target = { type: "grant", id: `more-${i}` } as const;
    g.events.push(event({ id: `raise-${i}`, kind: "dispute", target }));
    g.events.push(
      event({
        id: `settle-${i}`,
        kind: "resolve",
        target: { type: "event", id: `raise-${i}` },
        at: APRIL,
        actor: "reviewer:elsewhere",
        evidenceDigest: `sha256:${"b".repeat(64)}`,
      }),
    );
  }
  const started = performance.now();
  assert.equal(outcome(g, "font-synth", "display", APRIL), "eligible");
  // Searching all events for each grant took minutes at this size.
  assert.ok(performance.now() - started < 10_000);
});

test("two nodes that ask for the same words are both listed", () => {
  const g = gallery();
  const attribution = { required: true, text: "The same words" };
  for (const x of g.grants) x.attribution = attribution;
  const { obligations } = decide(g, { subject: "out-lattice", purpose: "display", at: MARCH });
  const owed = obligations.filter((o) => o.kind === "attribution").map((o) => o.node);
  assert.ok(owed.length > 1);
  assert.equal(new Set(owed).size, owed.length);
});

test("an altered decision is not current", () => {
  const g = gallery();
  const show = {
    subject: "out-show",
    purpose: "exhibit",
    at: MARCH,
    context: { venue: "venue-1" },
  } as const;
  const held = decide(g, { ...show, subject: "out-unknown" });
  assert.equal(held.outcome, "pending_review");
  const forged = { ...held, outcome: "eligible" } as const;
  assert.ok(!isCurrent(forged, g, { ...show, subject: "out-unknown" }));
  const good = decide(g, show);
  assert.ok(isCurrent(good, g, show));
  assert.ok(good.obligations.length > 0);
  for (const change of [
    { validUntil: null },
    { obligations: [] },
    { policyVersion: "rights-policy/1.4.0" },
    { graphDigest: `sha256:${"0".repeat(64)}` },
  ])
    assert.ok(!isCurrent({ ...good, ...change }, g, show), JSON.stringify(change));
});

test("a decision stops at the exact end of its grant", () => {
  const g = gallery();
  for (const x of g.grants) x.expiresAt = APRIL;
  const use = { subject: "out-lattice", purpose: "display", at: MARCH } as const;
  const held = decide(g, use);
  assert.equal(held.validUntil, APRIL);
  assert.ok(isCurrent(held, g, { ...use, at: "2026-03-31T23:59:59.999Z" }));
  assert.ok(!isCurrent(held, g, { ...use, at: APRIL }));
});

test("copies kept past the year 9999 are not purged early", () => {
  const g = gallery();
  for (const x of g.grants) {
    x.expiresAt = "9999-06-01T00:00:00.000Z";
    x.retention.daysAfterEnd = 36_500;
  }
  assert.equal(retention(g, "out-lattice", MARCH).action, "retain");
});

test("a long chain of works is decided in time that grows with its length", () => {
  const g = gallery();
  const count = 4000;
  for (let i = 0; i < count; i++) {
    g.nodes.push({ id: `chain-${i}`, kind: "derivative", material: "synthetic" });
    g.edges.push({
      from: `chain-${i}`,
      to: i + 1 < count ? `chain-${i + 1}` : "src-lattice",
      relation: "derived-from",
    });
  }
  const started = performance.now();
  assert.equal(outcome(g, "chain-0", "display"), "pending_review");
  // Quadratic walks took minutes at this size. The margin allows for a busy machine.
  assert.ok(performance.now() - started < 10_000);
});

test("a circle of made things does not declare its inputs", () => {
  const g = gallery();
  g.edges.push(
    { from: "out-bare", to: "weights-tool-only", relation: "derived-from" },
    { from: "weights-tool-only", to: "out-bare", relation: "derived-from" },
  );
  const found = decide(g, { subject: "out-bare", purpose: "display", at: MARCH });
  assert.notEqual(found.outcome, "eligible");
  assert.ok(found.reasons.some((r) => r.node === "out-bare" && r.code === "INPUTS_NOT_DECLARED"));
});

test("retention separates keeping bytes from using them", () => {
  const g = gallery();
  assert.deepEqual(retention(g, "out-lattice", MARCH), { action: "retain", until: null });
  assert.equal(retention(g, "src-unknown", MARCH).action, "review");
  const withdrawn = applyEvent(g, event({})).graph;
  assert.deepEqual(retention(withdrawn, "out-lattice", MARCH), {
    action: "retain",
    until: "2026-03-31T00:00:00.000Z",
  });
  assert.equal(retention(withdrawn, "out-lattice", "2026-03-31T00:00:00.000Z").action, "purge");
  const down = applyEvent(
    g,
    event({ kind: "takedown", target: { type: "node", id: "font-synth" } }),
  ).graph;
  assert.equal(retention(down, "out-lattice", MARCH).action, "purge");
  const held = applyEvent(
    g,
    event({ kind: "dispute", target: { type: "node", id: "font-synth" } }),
  ).graph;
  assert.equal(retention(held, "out-lattice", MARCH).action, "hold");
});

test("training consent follows a model into everything made with it", () => {
  const g = gallery();
  assert.equal(outcome(g, "out-consented", "display"), "eligible");
  const attributed = gallery();
  const yes = attributed.grants.find((x) => x.id === "g-ds-yes")!;
  yes.attribution = { required: true, text: "Synthetic data" };
  const d = decide(attributed, { subject: "out-consented", purpose: "display", at: MARCH });
  assert.equal(d.obligations.filter((o) => o.node === "ds-consented").length, 1);
  const { graph } = applyEvent(g, event({ target: { type: "grant", id: "g-ds-yes" } }));
  assert.equal(outcome(graph, "out-consented", "display"), "denied");
  // A refusal to train counts even where the data may be shown.
  const refused = gallery();
  const consent = refused.grants.find((x) => x.id === "g-ds-yes")!;
  consent.permits = consent.permits.filter((p) => p !== "training");
  consent.prohibits = ["training"];
  assert.equal(outcome(refused, "ds-consented", "display"), "eligible");
  assert.equal(outcome(refused, "out-consented", "display"), "denied");
});

test("dependency cycles terminate", () => {
  const g = gallery();
  g.edges.push({ from: "platform", to: "out-lattice", relation: "uses" });
  assert.equal(outcome(g, "out-lattice", "display"), "eligible");
});

/** Random valid graphs, biased towards the edge cases that matter. */
function randomGraph(rand: () => number): RightsGraph {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
  const chance = (p: number) => rand() < p;
  const times = [
    "2026-01-01T00:00:00.000Z",
    "2026-02-01T00:00:00.000Z",
    MARCH,
    APRIL,
    "2026-05-01T00:00:00.000Z",
  ];
  const nodes = Array.from({ length: 1 + Math.floor(rand() * 4) }, (_, i) => ({
    id: `n${i}`,
    kind: pick([
      "output",
      "font",
      "dataset",
      "dataset",
      "model-weights",
      "platform-software",
      "dependency",
    ] as const),
    material: "synthetic" as const,
  }));
  const grants: Grant[] = nodes.flatMap((n) =>
    Array.from({ length: chance(0.08) ? 0 : 1 + Math.floor(rand() * 2) }, (_, i) => {
      const permits = RIGHTS_PURPOSES.filter(() => chance(0.75));
      const from = chance(0.85) ? 0 : 1 + Math.floor(rand() * 2);
      return {
        id: `${n.id}-g${i}`,
        subject: n.id,
        recordedBy: pick(["recorder:a", "recorder:a", "recorder:c"]),
        permits,
        prohibits: RIGHTS_PURPOSES.filter((p) => !permits.includes(p) && chance(0.3)),
        basis: {
          type: pick([
            "agreement",
            "agreement",
            "agreement",
            "artist-statement",
            "license",
            "public-domain",
            "platform-default",
            "public-url",
            "unknown",
          ] as const),
        },
        evidence: [
          {
            ref: "synthetic:x",
            digest: `sha256:${"c".repeat(64)}`,
            verification: pick([
              "verified",
              "verified",
              "verified",
              "verified",
              "unverified",
              "disputed",
            ] as const),
            verifiedBy: chance(0.92) ? "reviewer:b" : "recorder:a",
            verifiedAt: pick(times.slice(0, 3)),
          },
        ],
        validFrom: times[from]!,
        expiresAt: chance(0.75) ? null : times[from + 1 + Math.floor(rand() * (4 - from))]!,
        ...(chance(0.15)
          ? {
              limits: {
                maxCopies: 5,
                ...(chance(0.5) ? { venues: ["venue-1"] } : {}),
                ...(chance(0.5) ? { territories: ["PT"] } : {}),
              },
            }
          : {}),
        attribution: { required: false },
        aiDisclosure: { required: false },
        retention: { daysAfterEnd: null },
      } satisfies Grant;
    }),
  );
  const events: RightsEvent[] = [];
  if (chance(0.35)) {
    const onGrant = grants.length > 0 && chance(0.5);
    const kind = pick(["withdraw", "dispute", "takedown", "quarantine"] as const);
    events.push(
      event({
        kind,
        at: pick(times.slice(0, 4)),
        target: onGrant
          ? { type: "grant", id: pick(grants).id }
          : { type: "node", id: pick(nodes).id },
      }),
    );
    if (kind !== "withdraw" && chance(0.5))
      events.push(
        event({
          id: "ev-2",
          kind: "resolve",
          at: "2026-04-01T00:00:00.000Z",
          actor: pick(["reviewer:b", "reviewer:b", "recorder:c"]),
          target: { type: "event", id: "ev-1" },
          evidenceDigest: `sha256:${"d".repeat(64)}`,
        }),
      );
  }
  return {
    schemaVersion: "rights-graph/1",
    graphId: "random",
    nodes,
    grants,
    events,
    edges: nodes.flatMap((a) =>
      nodes
        .filter((b) => a !== b && chance(0.2))
        .map((b) => ({
          from: a.id,
          to: b.id,
          relation:
            a.kind === "model-weights" && chance(0.5) ? ("trained-on" as const) : ("uses" as const),
        })),
    ),
  };
}

test("agrees with the separately written Python policy on 3000 random graphs", (t) => {
  if (spawnSync("python3", ["--version"]).status !== 0) {
    t.skip("python3 is unavailable");
    return;
  }
  let s = 0x5eed;
  const rand = () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  const jobs = Array.from({ length: 3000 }, () => {
    const graph = randomGraph(rand);
    assert.deepEqual(graphProblems(graph), []);
    return {
      graph,
      requests: RIGHTS_PURPOSES.map((purpose) => ({
        subject: "n0",
        purpose,
        at: rand() < 0.7 ? MARCH : APRIL,
        ...(rand() < 0.8
          ? {
              context: {
                copies: 1 + Math.floor(rand() * 7),
                venue: rand() < 0.8 ? "venue-1" : "venue-2",
                territory: rand() < 0.8 ? "PT" : "FR",
              },
            }
          : {}),
      })),
    };
  });
  const run = spawnSync(
    "python3",
    ["-I", new URL("../reference/policy.py", import.meta.url).pathname],
    {
      input: jobs.map((j) => JSON.stringify(j)).join("\n"),
      encoding: "utf8",
      maxBuffer: 1 << 26,
    },
  );
  assert.equal(run.status, 0, run.stderr);
  const theirs = run.stdout
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Outcome[]);
  const tally: Record<string, number> = {};
  jobs.forEach((job, i) => {
    job.requests.forEach((r, k) => {
      const mine = decide(job.graph, r);
      tally[mine.outcome] = (tally[mine.outcome] ?? 0) + 1;
      assert.equal(
        mine.outcome,
        theirs[i]?.[k],
        JSON.stringify({ r, graph: job.graph, reasons: mine.reasons }),
      );
      if (mine.outcome === "eligible")
        assert.ok(mine.reasons.every((x) => x.grant && x.outcome === "eligible"));
    });
  });
  // Guard against a generator that only ever exercises one branch.
  for (const o of ["eligible", "denied", "pending_review"])
    assert.ok((tally[o] ?? 0) > 1000, `${o}: ${tally[o] ?? 0}`);
});

test("cached rights expire when independently verified evidence changes the controlling grant", () => {
  const g = gallery();
  const original = g.grants.find(
    (grant) => grant.subject === DISPLAY.subject && grant.permits.includes("display"),
  );
  assert.ok(original);
  const scheduled: Grant = {
    ...original,
    id: "a-scheduled-display",
    evidence: original.evidence.map((entry) => ({ ...entry, verifiedAt: APRIL })),
    attribution: { required: true, text: "Credit from later reviewed scope" },
  };
  g.grants.push(scheduled);
  const first = decide(g, DISPLAY);
  assert.equal(first.outcome, "eligible");
  assert.equal(first.validUntil, APRIL);
  assert.ok(!isCurrent(first, g, { ...DISPLAY, at: APRIL }));
  const later = decide(g, { ...DISPLAY, at: APRIL });
  assert.equal(later.outcome, "eligible");
  assert.ok(later.obligations.some(({ text }) => text === scheduled.attribution.text));
});
