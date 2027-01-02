import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { approveBrief } from "../../../native/contracts/src/artist-brief/brief.ts";
import { parseBrief } from "../../../native/contracts/src/artist-brief/parser.ts";
import { selectDirection } from "../../../research/art-direction/src/direction.ts";
import { decodeGlb } from "../../procedural-3d/src/gltf.ts";
import { planMathStudy, selectMathMethods, type MappedSample } from "../src/math-plan.ts";
import { renderMathStudy } from "../src/math-render.ts";
import { fixtureRequest, fixtureSelection } from "../src/math-fixtures.ts";

const signal = new AbortController().signal;
const permit = () => true;
const source = {
  sourceDigest: "sha256:" + "1".repeat(64),
  sample: 3,
  unit: "normalized",
  purpose: "artwork-transform",
  value: 0.75,
} satisfies MappedSample;

test("approved planning uses compatible methods and refuses unaccepted format losses", () => {
  const selection = fixtureSelection("attractor-ribbon");
  const request = fixtureRequest("attractor-ribbon");
  assert.deepEqual(
    selectMathMethods(selection, ["trace"], request.output).choices.map(({ id }) => id),
    ["attractor-ribbon"],
  );
  const section = fixtureRequest("four-space-section");
  assert.throws(
    () => planMathStudy(selection, { ...section, acceptedLosses: [] }),
    /review_study_losses/u,
  );
  assert.throws(
    () => planMathStudy(selection, { ...section, controls: { angle_xy: Infinity } }),
    /invalid_study_control/u,
  );
  assert.throws(
    () =>
      planMathStudy(selection, {
        ...request,
        output: { ...request.output, medium: "raster", method: "procedural_still" },
      }),
    /incompatible_medium/u,
  );
  assert.throws(
    () =>
      planMathStudy(fixtureSelection("semantic-scene"), {
        ...section,
        output: { ...section.output },
        method: "four-space-section",
      }),
    /unsupported_brief_field/u,
  );
});

test("mapped controls require purpose authorization and retain independent architectural geometry", () => {
  const method = "pavilion";
  const selection = fixtureSelection(method);
  const sourceAllows = (sample: MappedSample) =>
    sample.sourceDigest === source.sourceDigest && sample.value === source.value;
  const primary = fixtureRequest(method);
  const request = { ...primary, binding: { control: "openness", sample: source } };
  assert.throws(() => planMathStudy(selection, request), /unapproved_mapped_sample/u);
  assert.throws(
    () => planMathStudy(selection, { ...request, controls: { openness: 0.5 } }, sourceAllows),
    /mapped_control_locked/u,
  );
  assert.throws(
    () =>
      planMathStudy(
        selection,
        { ...request, binding: { ...request.binding, control: "toString" } },
        sourceAllows,
      ),
    /mapped_control_locked/u,
  );
  const plan = planMathStudy(selection, request, sourceAllows);
  assert.equal(plan.values["openness"], 0.75);
  assert.deepEqual(plan.source, { control: "openness", digest: source.sourceDigest, sample: 3 });
  const base = planMathStudy(selection, primary);
  const first = renderMathStudy(selection, primary, base.digest, permit, signal);
  const second = renderMathStudy(selection, request, plan.digest, permit, signal, sourceAllows);
  const a = first.files.get("pavilion.glb"),
    b = second.files.get("pavilion.glb");
  assert.ok(a && b);
  assert.notDeepEqual(a, b);
  const fixed = (file: Uint8Array) =>
    decodeGlb(file).instances.filter(({ id }) => id === "floor" || id.startsWith("post-"));
  assert.deepEqual(fixed(a), fixed(b));
  assert.doesNotMatch(JSON.stringify(plan), /"unit":"normalized"/u);
});

test("plan digests separate mathematical state and presentation, and stale approval cannot execute", () => {
  const selection = fixtureSelection("flame-exposure");
  const request = fixtureRequest("flame-exposure");
  const first = planMathStudy(selection, request);
  const exposure = planMathStudy(selection, { ...request, controls: { exposure: 2 } });
  assert.equal(first.state, exposure.state);
  assert.notEqual(first.digest, exposure.digest);
  assert.notEqual(
    first.state,
    planMathStudy(selection, { ...request, output: { ...request.output, seed: 7 } }).state,
  );
  let asked = false;
  assert.throws(
    () =>
      renderMathStudy(
        selection,
        { ...request, controls: { exposure: 2 } },
        first.digest,
        () => {
          asked = true;
          return true;
        },
        signal,
      ),
    /stale_math_approval/u,
  );
  assert.equal(asked, false);
  assert.throws(
    () => renderMathStudy(selection, request, first.digest, () => false, signal),
    /math_dispatch_denied/u,
  );
});

test("a reviewed palette changes the issued pigment stops while keeping the mathematical state", () => {
  const request = fixtureRequest("julia-orbit");
  const original = planMathStudy(fixtureSelection("julia-orbit"), request);
  const review = parseBrief("quiet storm; use blue; use no red", "en");
  const selection = selectDirection(approveBrief(review, review.revision), "flow-lines");
  const blue = planMathStudy(selection, request);
  assert.equal(blue.state, original.state);
  assert.notEqual(blue.digest, original.digest);
  assert.equal(blue.paint?.role, "blue");
  assert.ok(blue.paint.stops.every(([r = 0, g = 0, b = 0]) => b > g && g > r));
  assert.equal(planMathStudy(fixtureSelection("julia-orbit"), request).digest, original.digest);
});

test("the spatial adapter delivers checked mesh and separate dimensional and scene recipes", () => {
  for (const method of ["four-space-section", "semantic-scene", "moving-density"] as const) {
    const request = fixtureRequest(method);
    const selection = fixtureSelection(method);
    const plan = planMathStudy(selection, request);
    const result = renderMathStudy(selection, request, plan.digest, permit, signal);
    assert.ok(result.files.has(result.entrypoint));
    assert.equal(result.evidence.plan, plan.digest);
    const required =
      method === "semantic-scene"
        ? ["scene.json", "visibility.json", "cameras.json"]
        : ["dimension.json"];
    assert.ok(required.every((name) => result.files.has(name)));
  }
});

test("actual Python quantum-walk output retains probability and calibrated scope", (t) => {
  const check = spawnSync("python3", ["--version"]);
  if ((check.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT")
    return t.skip("python_unavailable");
  assert.equal(check.status, 0);
  const request = fixtureRequest("quantum-walk");
  const selection = fixtureSelection("quantum-walk");
  const plan = planMathStudy(selection, request);
  const result = renderMathStudy(selection, request, plan.digest, permit, signal);
  const readback: unknown = JSON.parse(new TextDecoder().decode(result.files.get("walk.json")));
  assert.ok(
    readback && typeof readback === "object" && "maxMassError" in readback && "modes" in readback,
  );
  assert.ok(typeof readback.maxMassError === "number" && readback.maxMassError < 1e-12);
  assert.equal(plan.interpretation, "classical-quantum-walk-simulation");
  assert.equal(plan.spatialDimension, 1);
});
