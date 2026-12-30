import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "../../../packages/contracts/src/index.ts";
import {
  browserPort,
  compareTraces,
  portPlan,
  preserveHandRegion,
  referenceTrace,
  type Trace,
} from "../src/port.ts";
import { PORT_FIXTURES, REPLAY, study } from "./fixtures.ts";

for (const [id, program] of Object.entries(PORT_FIXTURES)) {
  test(id + " preserves the canonical graph across three source emitters", () => {
    const expected = referenceTrace(program, REPLAY);
    const web = browserPort(program, "p5");
    assert.equal(web.status, "compiled");
    for (const target of ["processing", "py5"] as const) {
      const proposed = portPlan(program, target);
      assert.equal(proposed.status, "planned");
      assert.deepEqual(proposed.losses, []);
      assert.equal(proposed.digest, expected.graph);
      const encoded = JSON.parse(JSON.stringify(proposed.program)) as typeof program;
      assert.deepEqual(compareTraces(expected, referenceTrace(encoded, REPLAY)).failures, []);
    }
  });
}

test("reference endpoint and alpha values preserve construction order", () => {
  const wave = referenceTrace(PORT_FIXTURES["curve-endpoints"], REPLAY).observations[0]?.marks;
  assert.ok(wave);
  assert.equal(wave.length, 7);
  assert.equal(wave[0]?.x, 14.399999999999999);
  assert.equal(wave.at(-1)?.x, 105.6);
  assert.ok(Math.abs((wave.at(-1)?.y ?? 0) - 36) < 1e-10);
  const stack = referenceTrace(PORT_FIXTURES["alpha-overlay"], REPLAY).observations[0]?.marks;
  assert.ok(stack);
  assert.equal(stack[0]?.alpha, 0.6);
  assert.equal(stack.at(-1)?.alpha, 0.35);
  assert.equal(stack.at(-1)?.ink, 1);
});

test("geometry and clock comparison detects common cross-language drift", () => {
  const curve = referenceTrace(PORT_FIXTURES["moving-frame"], REPLAY);
  const drift = (
    trace: Trace,
    edit: (
      mark: Trace["observations"][number]["marks"][number],
      index: number,
    ) => Trace["observations"][number]["marks"][number],
  ) => ({
    ...trace,
    observations: trace.observations.map((sample) => ({
      ...sample,
      marks: sample.marks.map(edit),
    })),
  });
  assert.deepEqual(
    compareTraces(
      curve,
      drift(curve, (p) => ({ ...p, y: curve.height - p.y })),
    ).failures,
    ["geometry"],
  );
  assert.deepEqual(
    compareTraces(
      curve,
      drift(curve, (p) => ({ ...p, x: p.x + 0.8, y: p.y - 0.5 })),
    ).failures,
    ["geometry"],
  );
  assert.deepEqual(
    compareTraces(
      curve,
      drift(curve, (p, index) => (index === 8 ? { ...p, x: p.x - 0.125 } : p)),
    ).failures,
    ["geometry"],
  );
  const islands = referenceTrace(PORT_FIXTURES["seeded-islands"], REPLAY);
  const changedSeed = referenceTrace({ ...PORT_FIXTURES["seeded-islands"], seed: 18 }, REPLAY);
  assert.ok(
    compareTraces(islands, { ...changedSeed, graph: islands.graph }).failures.includes("geometry"),
  );
  assert.deepEqual(
    compareTraces(
      curve,
      drift(curve, (p) => ({ ...p, alpha: p.alpha / 255 })),
    ).failures,
    ["alpha"],
  );
  assert.deepEqual(
    compareTraces(curve, {
      ...curve,
      pixelDensity: 2,
      observations: curve.observations.map((o) => ({
        ...o,
        frame: o.frame + 1,
        pointer: { x: o.pointer.x, y: 1 - o.pointer.y },
      })),
    }).failures,
    ["backing_scale", "frame_origin", "input_mapping"],
  );
});

test("static output requires a chosen frame and unsupported constructs report node-level loss", () => {
  const blocked = portPlan(PORT_FIXTURES["moving-frame"], "svg");
  assert.equal(blocked.status, "blocked");
  assert.ok(blocked.losses.some(({ code }) => code === "static_frame_only"));
  const chosen = portPlan(PORT_FIXTURES["moving-frame"], "svg", 8);
  assert.equal(chosen.status, "planned");
  assert.ok(chosen.losses.some(({ code }) => code === "static_frame_only"));
  assert.deepEqual(portPlan(study("nested-blooms"), "py5").losses, [
    { code: "unsupported_operator", nodes: ["layer-0"] },
  ]);
});

test("artist bytes survive same-region changes and require review for a stale or translated base", () => {
  const prior = "py5.circle(x, y, 4)\n";
  const content = "# artist: leave this edge open\n" + prior;
  const region = { id: "ink", dialect: "py5", base: sha256(prior), content } as const;
  assert.deepEqual(preserveHandRegion(region, "py5", "ink", prior, prior), {
    status: "preserved",
    content,
    digest: sha256(content),
  });
  assert.equal(preserveHandRegion(region, "py5", "ink", prior, prior + "\n").status, "conflict");
  assert.equal(preserveHandRegion(region, "p5", "ink", prior, prior).status, "conflict");
});
