import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fixture, firstDivergence, reference, type Fault, type Fixture } from "../src/fixtures.ts";
import { checkResources, locateDiagnostic, planPipeline } from "../src/graph.ts";

const cases: readonly [Fixture, Fault, string][] = [
  ["displaced", "missing-displacement", "displace"],
  ["instances", "missing-instance", "instance"],
  ["blur", "wrong-border", "blur-x"],
  ["feedback", "stale-feedback", "feedback-repeat"],
  ["particles", "wrong-stride", "particle-update"],
  ["reduction", "lost-tail", "reduce"],
];
for (const [name, fault, first] of cases)
  test(`${name} faults produce a named first divergence`, () => {
    const graph = fixture(name),
      expected = reference(graph, 17);
    assert.equal(firstDivergence(expected, reference(graph, 17)), null);
    assert.equal(firstDivergence(expected, reference(graph, 17, fault))?.pass, first);
  });
test("dispatch, aliasing, missing dependencies and memory are checked before device calls", () => {
  const graph = fixture("particles");
  assert.deepEqual(planPipeline(graph).dispatch.get("particle-update"), [2, 2, 1]);
  assert.deepEqual(
    planPipeline(fixture("particles", 1, 1)).dispatch.get("particle-update"),
    [1, 1, 1],
  );
  const [pass] = graph.passes;
  assert.ok(pass);
  assert.throws(
    () => planPipeline({ ...graph, passes: [{ ...pass, reads: ["result"] }] }),
    /read_write_alias/u,
  );
  assert.throws(
    () => planPipeline({ ...graph, passes: [{ ...pass, workgroup: [64, 64, 1] }] }),
    /workgroup_limit/u,
  );
  assert.throws(() => planPipeline(graph, 1), /gpu_memory_budget/u);
  assert.deepEqual(
    locateDiagnostic("ERROR: 0:23: missing binding", [
      { first: 20, last: 40, pass: "update", stage: "compute" },
    ]),
    {
      line: 23,
      location: { first: 20, last: 40, pass: "update", stage: "compute" },
      repair: "match-group-binding-and-layout",
    },
  );
});
test("resource log rejects leaks and stale device generations", () => {
  assert.deepEqual(
    checkResources([
      { generation: 1, type: "create", ref: "front" },
      { generation: 1, type: "lost" },
      { generation: 1, type: "restore" },
      { generation: 2, type: "create", ref: "front" },
      { generation: 2, type: "release", ref: "front" },
      { generation: 2, type: "dispose" },
    ]),
    { faults: [], peak: 1, generation: 2 },
  );
  assert.deepEqual(
    checkResources([
      { generation: 1, type: "create", ref: "front" },
      { generation: 1, type: "dispose" },
    ]).faults,
    ["resource_transition", "leak_or_missing_dispose"],
  );
});
test("independent native CPU benchmark conformance", (t) => {
  const reply = spawnSync("python3", ["-B", "native/python/render-bench/test_bench.py"], {
    encoding: "utf8",
    timeout: 10000,
  });
  if (reply.error && "code" in reply.error && reply.error.code === "ENOENT") {
    t.skip("python3 unavailable");
    return;
  }
  assert.equal(reply.status, 0, reply.stderr);
  assert.match(reply.stderr, /Ran 2 tests/u);
});
