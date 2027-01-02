import assert from "node:assert/strict";
import { test } from "node:test";
import { runDemo } from "../../../apps/creative-demo/src/pipeline.ts";
import { parseManifest, recipeDigest } from "../../../packages/artwork-manifest/src/index.ts";
import { structuredDigest } from "../../../packages/contracts/src/index.ts";
import { programDigest } from "../../../packages/visual-program/src/program.ts";
import { rasterReference } from "../../../packages/visual-program/src/reference.ts";
import { compileProject, TARGETS } from "../../../packages/creative-compiler/src/compiler.ts";
import { prepareArtwork, preparedReceipt, rollbackStructuralRevision } from "../src/execution.ts";
import { EXECUTION_COHORT, executeMatchedCohort } from "../src/execution-cohort.ts";
import { captureTimes } from "../src/observations.ts";
import { compareCapturedRender } from "../src/render-evidence.ts";
import { reviewProgram, reviewRevision } from "../src/review.ts";
import { synthesize } from "../src/synthesis.ts";

const intent = EXECUTION_COHORT[0]!.intent;
const candidate = synthesize(intent).candidates[0]!;

test("matched execution stages distinct source trees and keeps the model row blocked", async () => {
  const results = await executeMatchedCohort();
  assert.equal(results.rows.length, 8);
  assert.ok(results.rows.every((row) => row.model.status === "blocked"));
  for (const row of results.rows) {
    assert.equal(row.cases[2]?.status, "prepared", row.id);
    assert.ok(row.distinctGraphs >= 2, row.id);
    assert.ok(row.distinctSequences >= 2, row.id);
  }
  const prepared = prepareArtwork(intent, candidate);
  assert.equal(prepared.status, "prepared");
  assert.equal(prepared.render.status, "awaiting_capture");
  assert.equal(prepared.graph.seed, intent.seed);
  assert.deepEqual(prepared.graph.palette, intent.palette);
  assert.equal(prepared.graph.controls.find(({ name }) => name === "density")?.locked, true);
  assert.ok(prepared.project.spans.some(({ id, kind }) => id === "density" && kind === "control"));
  assert.equal(preparedReceipt(prepared), preparedReceipt({ ...prepared }));
  assert.deepEqual(prepareArtwork(intent, { ...candidate, digest: "wrong" }), {
    status: "refused",
    reason: "candidate_identity_differs",
  });
});

test("capture verifier binds exact frames and distinguishes blank, frozen and tinted evidence", () => {
  const artwork = prepareArtwork(intent, candidate);
  assert.equal(artwork.status, "prepared");
  const { project, graph } = artwork;
  const frames = captureTimes(graph).map((frame) => ({
    ...rasterReference(graph, frame),
    frame,
  }));
  const packet = { project: project.digest, runtime: `sha256:${"f".repeat(64)}`, frames };
  const run = (capture = packet, verified = true) =>
    compareCapturedRender(
      graph,
      project,
      capture,
      { channel: 0, fraction: 0 },
      (scope) => verified && scope.project === project.digest && scope.frames.length === 3,
      { fixedFocus: true },
    );
  const exact = run();
  assert.equal(exact.status, "compared");
  assert.deepEqual(exact.problems, []);
  assert.deepEqual(run(packet, false), { status: "blocked", reason: "capture_receipt_unverified" });
  assert.equal(run({ ...packet, frames: frames.toReversed() }).status, "blocked");
  const frozen = run({
    ...packet,
    frames: frames.map((frame) => ({ ...frame, rgba: frames[0]!.rgba })),
  });
  assert.equal(frozen.status, "compared");
  assert.ok(frozen.problems.includes("frozen_motion"));
  const blank = run({
    ...packet,
    frames: frames.map((frame) => {
      const rgba = frame.rgba.map((_, i) => [17, 24, 39, 255][i % 4] ?? 0);
      return { ...frame, rgba };
    }),
  });
  assert.equal(blank.status, "compared");
  assert.ok(blank.problems.includes("empty_frame"));
  assert.ok(blank.problems.includes("missing_shapes"));
  const tinted = run({
    ...packet,
    frames: frames.map((frame) => ({
      ...frame,
      rgba: frame.rgba.map((v, i) => (i % 4 === 0 && v !== 17 ? v >> 1 : v)),
    })),
  });
  assert.equal(tinted.status, "compared");
  assert.ok(tinted.problems.includes("colour_or_compositing_drift"));
  assert.ok(tinted.problems.includes("focus_not_visible"));
});

test("a compiled but occluded anchor can be restored without touching controls or the outer stream", () => {
  // A palette swap changes the anchor ink only for this fixture. Reverse paint order
  // with an opaque wide outer mark that covers the focal pixel.
  const source = { ...intent, motion: false, frames: 1 };
  const neutral = synthesize(source).candidates[0]!;
  const old = neutral.program;
  const nodes = old.nodes.flatMap((node) => {
    if (node.id === "ink") {
      return [
        { id: "cover", op: "centre" as const, inputs: [], args: [12], stream: null },
        {
          id: "paper",
          op: "blend" as const,
          inputs: [node.inputs[0]!, "cover"],
          args: [],
          stream: null,
        },
        { ...node, inputs: ["paper"], args: [0, 1, 1] },
      ];
    }
    return [
      { ...node, inputs: node.id === "composition" ? [...node.inputs].reverse() : node.inputs },
    ];
  });
  const program = { ...old, nodes };
  const changed = { ...neutral, program, digest: programDigest(program) };
  const before = reviewProgram(source, program);
  assert.equal(before.status, "observed");
  assert.deepEqual(before.evidence.problems, ["focus_not_visible"]);
  const revision = reviewRevision(source, changed);
  assert.equal(revision.status, "refined");
  assert.deepEqual(revision.revision.changedNodes, ["composition"]);
  assert.deepEqual(revision.program.controls, old.controls);
  assert.equal(revision.program.seed, old.seed);
  assert.deepEqual(rollbackStructuralRevision(revision.program, revision), {
    status: "restored",
    program,
  });
  assert.equal(rollbackStructuralRevision(old, revision).status, "refused");
});

test("a Three.js shader bundle uses compiler-authored GLSL and exact reviewed vendor bytes", () => {
  const shaderIntent = EXECUTION_COHORT[2]!.intent;
  const graph = synthesize(shaderIntent).candidates[0]!.program;
  const standard = compileProject(graph, { target: "three", revision: TARGETS.three });
  const shader = compileProject(graph, {
    target: "three",
    revision: TARGETS.three,
    shader: "flat-glsl/v1",
  });
  assert.equal(standard.status, "compiled");
  assert.equal(shader.status, "compiled");
  assert.equal(shader.graph, standard.graph);
  assert.notEqual(shader.digest, standard.digest);
  assert.match(shader.files["flat-shader.mjs"] ?? "", /gl_Position/u);
  assert.match(shader.files["player.mjs"] ?? "", /new THREE.ShaderMaterial/u);
  assert.equal(shader.dependency, "missing_offline_library");
  assert.equal(
    compileProject(graph, { target: "canvas", revision: TARGETS.canvas, shader: "flat-glsl/v1" })
      .status,
    "blocked",
  );
});

test("source, manifest, and editable controls are bound in the staged Canvas handoff", () => {
  const request = { fixture: "gradient-grid", seed: 208, preset: "lagoon" } as const;
  const demo = runDemo(request);
  const received = parseManifest(demo.manifestBytes);
  const source = {
    ...intent,
    width: 96,
    height: 96,
    frames: 48,
    seed: request.seed,
    briefDigest: structuredDigest("creative-demo/v1/brief", request.fixture),
    palette: ["#79e5ca", "#ffc889"],
    arrangement: "constellation" as const,
    density: 18,
  };
  const proposal = synthesize(source).candidates[0]!;
  const prepared = prepareArtwork(source, proposal, { manifest: received });
  assert.equal(prepared.status, "prepared");
  assert.equal(prepared.manifest, demo.manifest);
  assert.equal(prepared.recipe, recipeDigest(received));
  assert.equal(prepared.project.digest, demo.project);
  const forged = {
    ...received,
    parameters: received.parameters.map((param) =>
      param.name === "density" && param.type === "integer" ? { ...param, value: 17 } : param,
    ),
  };
  assert.deepEqual(prepareArtwork(source, proposal, { manifest: forged }), {
    status: "refused",
    reason: "recipe_controls_differ",
  });
});
