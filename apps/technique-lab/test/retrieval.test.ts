import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { sha256 } from "../../../packages/contracts/src/index.ts";
import { Library, loadLibrary, type Contents } from "../../../knowledge/creative/src/index.ts";
import type { Grant, RightsGraph } from "../../../governance/rights/src/index.ts";
import {
  diagramDigest,
  retrieveTechniques,
  type Diagram,
  type TechniqueRequest,
} from "../src/retrieval.ts";
import { rasterReferenceDigest, type RasterEvidence } from "../src/raster.ts";
import { INPUTS, PROFILES, type Feature } from "../src/profiles.ts";
import { approveBrief } from "../../../native/contracts/src/artist-brief/brief.ts";
import { parseBrief } from "../../../native/contracts/src/artist-brief/parser.ts";
import { planTechnique } from "../src/integration.ts";

const at = "2026-03-01T00:00:00.000Z";
const start = "2026-01-01T00:00:00.000Z";
const base = loadLibrary();
const source = {
  id: "original-fixture-reference",
  title: "Synthetic proof text",
  authors: "Test fixture",
  published: "2026",
  version: "fixture-1",
  locator: "https://example.invalid/synthetic-proof",
  doi: null,
  rights: { disposition: "cite-only", licence: null },
  checked: { on: "2026-01-01", how: "page-read", open: null },
};
const grant = (subject: string, permits: Grant["permits"]): Grant => ({
  id: `allow-${subject}`,
  subject,
  basis: { type: "agreement", identifier: "offline-fixture" },
  recordedBy: "fixture-editor",
  permits,
  prohibits: [],
  evidence: [
    {
      ref: "fixture-rights",
      digest: `sha256:${"f".repeat(64)}`,
      verification: "verified",
      verifiedAt: start,
      verifiedBy: "fixture-rights-reader",
    },
  ],
  validFrom: start,
  expiresAt: null,
  attribution: { required: false },
  aiDisclosure: { required: false },
  retention: { daysAfterEnd: null },
});

function synthetic() {
  const ids = new Set(PROFILES.map((profile) => profile.id));
  const contents: Contents = {
    cards: base.cards
      .filter((card) => ids.has(card.id))
      .map((card) => ({
        ...card,
        sources: [{ id: source.id, role: "definition" }],
        needs: [],
      })),
    sources: [source],
    support: {},
    reviews: [],
  };
  const draft = new Library(contents);
  const library = new Library({
    ...contents,
    reviews: draft.cards.map((card) => ({
      card: card.id,
      verdict: "approved",
      reviewer: "fixture-reviewer",
      at: "2026-02-01",
      note: "Synthetic test snapshot only.",
      digest: draft.digest(card.id),
    })),
  });
  const graph: RightsGraph = {
    schemaVersion: "rights-graph/1",
    graphId: "technique-fixture",
    nodes: draft.cards.map((card) => ({
      id: card.id,
      kind: "artist-source",
      material: "synthetic",
      digest: draft.digest(card.id),
    })),
    edges: [],
    events: [],
    grants: draft.cards.map((card) => grant(card.id, ["index", "cite"])),
  };
  return { library, graph };
}

const request = (text: string, changes: Partial<TechniqueRequest> = {}): TechniqueRequest => ({
  text,
  target: "canvas",
  inputs: INPUTS,
  precision: "f64",
  maxWork: 400,
  ...changes,
});

test("qualified recipes require both current review and a purpose-scoped exact rights grant", () => {
  const { graph, library } = synthetic();
  const outcome = retrieveTechniques(library, request("minimum gap"), { graph, at });
  assert.equal(outcome.candidates[0]?.card, "poisson-disc");
  assert.equal(outcome.candidates[0].exampleDisplay, "denied");
  assert.equal(outcome.candidates[0].assetPermission, "none");
  assert.equal(outcome.candidates[0].recipe.schema, "technique-recipe-intent/1");
  assert.equal(outcome.candidates[0].citations[0]?.revision, "fixture-1");
  assert.ok(outcome.candidates[0].repairHint.adjustment);
  const stale = structuredClone(graph);
  stale.nodes.find((node) => node.id === "poisson-disc")!.digest = `sha256:${"1".repeat(64)}`;
  assert.equal(
    retrieveTechniques(library, request("minimum gap"), { graph: stale, at }).outcome,
    "abstain",
  );
  graph.grants.find((row) => row.subject === "poisson-disc")!.expiresAt =
    "2026-02-01T00:00:00.000Z";
  assert.equal(
    retrieveTechniques(library, request("minimum gap"), { graph, at }).outcome,
    "abstain",
  );
  assert.equal(
    retrieveTechniques(base, request("minimum gap"), { graph: synthetic().graph, at }).outcome,
    "abstain",
  );
  const fresh = synthetic();
  fresh.library.revoke(source.id);
  assert.equal(
    retrieveTechniques(fresh.library, request("minimum gap"), { graph: fresh.graph, at }).outcome,
    "abstain",
  );
});

test("similar techniques fall away for work, precision, runtime and input requirements", () => {
  const { graph, library } = synthetic();
  const access = { graph, at };
  const mismatch = [
    request("triangular mesh", { maxWork: 150 }),
    request("triangular mesh", { precision: "f32" }),
    request("triangular mesh", { inputs: ["field"] }),
    request("reaction diffusion", { target: "svg" }),
    request("physical motion", { target: "svg", maxWork: 60 }),
  ];
  for (const q of mismatch) assert.equal(retrieveTechniques(library, q, access).outcome, "abstain");
  assert.equal(
    retrieveTechniques(library, request("physical motion"), access).candidates[0]?.card,
    "frame-indexed-replay",
  );
  assert.equal(
    retrieveTechniques(library, request("optical illusion versus actual displacement"), access)
      .outcome,
    "abstain",
  );
  assert.equal(
    retrieveTechniques(library, request("4D slice versus animated volume"), access).outcome,
    "abstain",
  );
});

test("permitted diagrams contribute local geometry cues without granting image reuse", () => {
  const { graph, library } = synthetic();
  const diagram: Diagram = {
    id: "fixture-diagram",
    marks: [0.2, 0.4, 0.6, 0.8].map((x) => ({ kind: "triangle", x, y: 0.75 })),
  };
  assert.equal(
    retrieveTechniques(library, request(""), { graph, at }, {}, diagram).reason,
    "diagram_rights_unavailable",
  );
  graph.nodes.push({
    id: diagram.id,
    kind: "asset",
    material: "synthetic",
    digest: diagramDigest(diagram),
  });
  graph.grants.push(grant(diagram.id, ["cite"]));
  assert.equal(
    retrieveTechniques(library, request(""), { graph, at }, {}, diagram).reason,
    "diagram_rights_unavailable",
  );
  graph.grants.at(-1)!.permits.push("image-study");
  const result = retrieveTechniques(library, request(""), { graph, at }, {}, diagram);
  assert.equal(result.candidates[0]?.card, "delaunay-triangulation");
  assert.equal(result.candidates[0].assetPermission, "none");
  const mutated = { ...diagram, marks: diagram.marks.slice(1) };
  assert.equal(
    retrieveTechniques(library, request(""), { graph, at }, {}, mutated).reason,
    "diagram_rights_unavailable",
  );
  graph.events.push({
    id: "remove-diagram",
    kind: "withdraw",
    target: { type: "node", id: diagram.id },
    at: "2026-02-12T00:00:00.000Z",
    actor: "fixture-reader",
    reason: "rights-holder-request",
  });
  assert.equal(
    retrieveTechniques(library, request(""), { graph, at }, {}, diagram).reason,
    "diagram_rights_unavailable",
  );
});

test("matched visual decisions use permitted pixel evidence without inferring a cause", (t) => {
  const { graph, library } = synthetic();
  const width = 32,
    height = 32;
  const clear = new Uint8Array(width * height * 4);
  const islands = Uint8Array.from(clear);
  for (const [x, y] of [
    [6, 6],
    [6, 24],
    [24, 6],
    [24, 24],
  ] as const) {
    islands[(y * width + x) * 4 + 3] = 255;
  }
  const translucent = Uint8Array.from(clear);
  for (let x = 0; x < width; x++) {
    translucent[(12 * width + x) * 4 + 3] = 128;
    translucent[(13 * width + x) * 4 + 3] = 255;
  }
  const flat = Uint8Array.from(clear, (_, i) => (i % 4 === 3 ? 255 : 0));
  const cases = [
    { id: "spacing", data: islands, expected: "poisson-disc", reason: null },
    { id: "compositing", data: translucent, expected: "source-over", reason: null },
    { id: "transparent", data: clear, expected: null, reason: "fully_transparent_reference" },
    { id: "opaque", data: flat, expected: null, reason: "eligible_evidence_missing" },
  ] as const;
  let withPixels = 0;
  let textOnly = 0;
  const access = { graph, at };
  const brief = request("Inspect this reference");
  for (const item of cases) {
    const reference = { subject: `original-${item.id}`, width, height, pixels: sha256(item.data) };
    const evidence = { reference, read: () => item.data };
    const refused: RasterEvidence = {
      reference,
      read: () => assert.fail("unauthorized pixels were read"),
    };
    assert.equal(
      retrieveTechniques(library, brief, access, {}, undefined, refused).reason,
      "raster_evidence_unavailable",
    );
    graph.nodes.push({
      id: reference.subject,
      kind: "asset",
      material: "synthetic",
      digest: rasterReferenceDigest(reference),
    });
    graph.grants.push(grant(reference.subject, ["cite"]));
    assert.equal(
      retrieveTechniques(library, brief, access, {}, undefined, refused).reason,
      "raster_evidence_unavailable",
    );
    graph.grants.at(-1)!.permits.push("image-study");
    const result = retrieveTechniques(library, brief, access, {}, undefined, evidence);
    const baseline = retrieveTechniques(library, brief, access);
    const accepted = (x: typeof result) => (x.candidates[0]?.card ?? null) === item.expected;
    withPixels += Number(accepted(result));
    textOnly += Number(accepted(baseline));
    assert.equal(result.reason, item.reason);
    if ("visualEvidence" in result) {
      assert.equal(result.visualEvidence.confidence, "pixel-observation");
      assert.equal(result.visualEvidence.digest, rasterReferenceDigest(reference));
    } else assert.fail("missing visual trace");
    if (item.expected !== null)
      assert.equal(result.candidates[0]?.confidence, "reviewed-method-match");
    const differentBytes = Uint8Array.from(item.data);
    differentBytes[0] = 45;
    assert.equal(
      retrieveTechniques(library, brief, access, {}, undefined, {
        ...evidence,
        read: () => differentBytes,
      }).reason,
      "raster_evidence_unavailable",
    );
    const withdrawn = {
      ...evidence,
      read: () => {
        graph.grants.at(-1)!.permits = ["cite"];
        return item.data;
      },
    };
    assert.equal(
      retrieveTechniques(library, brief, access, {}, undefined, withdrawn).reason,
      "raster_evidence_unavailable",
    );
  }
  assert.equal(withPixels, 4);
  assert.equal(textOnly, 2);
  t.diagnostic(
    JSON.stringify({
      evidenceClass: "synthetic",
      cases: cases.length,
      textOnly,
      withPixels,
      foundationModel: "not-run",
    }),
  );
});

test("frozen test judgments compare lexical, structured relationships and hybrid retrieval", (t) => {
  const fixtures = JSON.parse(
    readFileSync(new URL("./ranking_cases.json", import.meta.url), "utf8"),
  ) as [string, Feature, string][];
  assert.equal(fixtures.length, 40);
  const { graph, library } = synthetic();
  const metrics = (ranker: TechniqueRequest["ranker"]) => {
    let recall = 0,
      reciprocal = 0,
      cited = 0;
    for (const [expected, hint, text] of fixtures) {
      const q = request(text);
      if (ranker !== undefined) Object.assign(q, { ranker });
      if (ranker !== "lexical") Object.assign(q, { features: [hint] });
      const result = retrieveTechniques(library, q, { graph, at });
      const rank = result.candidates.findIndex((c) => c.card === expected);
      recall += Number(rank >= 0);
      reciprocal += rank >= 0 ? 1 / (rank + 1) : 0;
      cited += Number(
        rank >= 0 && result.candidates[rank]!.citations.every((c) => c.locator === source.locator),
      );
    }
    return { recallAt3: recall, meanReciprocalRank: reciprocal / fixtures.length, cited };
  };
  const scores = {
    lexical: metrics("lexical"),
    facets: metrics("facets"),
    hybrid: metrics("hybrid"),
    textOnlyHybrid: fixtures.filter(([expected, , text]) =>
      retrieveTechniques(library, request(text), { graph, at }).candidates.some(
        (c) => c.card === expected,
      ),
    ).length,
  };
  assert.ok(scores.hybrid.recallAt3 >= 32);
  assert.ok(scores.hybrid.recallAt3 >= scores.lexical.recallAt3);
  assert.equal(scores.hybrid.cited, scores.hybrid.recallAt3);
  const unsupported = [
    "Unknown ancient technique",
    "an unlicensed reconstruction",
    "4d slice",
    "static optical illusion",
    "animated volume",
    "mixing an orchestral score",
    "weight restoration",
    "hidden renderer asset",
    "floating breakpoints with no drawing",
    "metadata export",
  ];
  for (const q of unsupported)
    assert.equal(retrieveTechniques(library, request(q), { graph, at }).outcome, "abstain", q);
  t.diagnostic(
    JSON.stringify({
      evidenceClass: "synthetic",
      scores,
      unsupportedAbstentions: unsupported.length,
    }),
  );
});

test("the approved brief consumes one scoped method and keeps artist constraints", () => {
  const { graph, library } = synthetic();
  const brief = approveBrief(parseBrief("Keep the centre fixed.", "en"), 1);
  const target = {
    outputs: ["svg"],
    effects: ["geometry"],
    requiredLanguage: "typescript",
    preferredLanguage: null,
    requiredHost: "browser",
    requireOffline: true,
    minimumStage: "documented",
    allowSynthetic: false,
    workload: "synthetic-study",
    maxLatencyP95Ms: null,
  } as const;
  const host = {
    id: "synthetic-host",
    offline: true,
    availableMiB: 512,
    hosts: ["browser"],
    devices: ["cpu"],
    installed: ["typed-svg"],
    qualified: [],
    licenseApproved: ["typed-svg"],
    evidence: [],
  } as const;
  const use = { request: request("minimum gap", { target: "svg" }), access: { graph, at } };
  const narrated = planTechnique(brief, target, host, library, {}, undefined, use);
  assert.equal(narrated.outcome, "candidates");
  assert.deepEqual(narrated.locks, [{ field: "centreFixed", value: true }]);
  assert.equal(narrated.methods[0]?.id, "poisson-disc");
  assert.equal(planTechnique(brief, target, host, library).outcome, "abstain");
  const history = { text: "Medieval Panorama", locale: "en", date: [1100, 1150] as const };
  assert.equal(
    planTechnique(brief, target, host, library, {}, history, use).refusal,
    "historical_evidence_unavailable",
  );
});
