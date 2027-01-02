import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { test } from "node:test";
import type { BrowserLab } from "../../browser/src/index.ts";
import { inspectDevice } from "../src/browser.ts";
import {
  comparePassReadback,
  fixture,
  firstDivergence,
  reference,
  type Fault,
  type Fixture,
} from "../src/fixtures.ts";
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
  assert.match(reply.stderr, /Ran 3 tests/u);
});

test("pass receipt checks shape and rejects invalid words before typed conversion", () => {
  const oracle = reference(fixture("feedback", 3, 5), 17);
  const observed = oracle.map(({ id, values }) => ({ id, values: Array.from(values) }));
  const perfect = comparePassReadback(oracle, observed);
  assert.equal(perfect.status, "compared");
  assert.equal(perfect.divergence, null);
  const [first, second] = observed;
  assert.ok(first && second);
  assert.equal(comparePassReadback(oracle, [second, first]).status, "refused");
  for (const word of [NaN, Infinity, -1, 0.25, 0x100000000]) {
    const values: number[] = [word, ...first.values.slice(1)];
    assert.deepEqual(comparePassReadback(oracle, [{ id: first.id, values }, second]), {
      status: "refused",
      reason: "readback_invalid_word",
      pass: first.id,
    });
  }
  const different = comparePassReadback(oracle, [
    first,
    {
      ...second,
      values: [(second.values[0] ?? 0) + 1, ...second.values.slice(1)],
    },
  ]);
  assert.equal(different.status, "compared");
  assert.equal(different.divergence?.pass, second.id);
  assert.equal(different.passes[1]?.maximumDelta, 1);
  assert.notEqual(perfect.passes.at(1)?.digest, different.passes.at(1)?.digest);
});

test("browser staging bytes are enforced ahead of device admission", async () => {
  const forbidden = {
    open() {
      assert.fail("device opened before budget admission");
    },
  };
  await assert.rejects(
    inspectDevice(forbidden as unknown as BrowserLab, "blur", 11, 7, 17, 1000, "webgpu"),
    /browser_allocation_budget/u,
  );
  assert.deepEqual(
    await inspectDevice(
      forbidden as unknown as BrowserLab,
      "particles",
      11,
      7,
      17,
      undefined,
      "webgl2",
    ),
    {
      status: "unavailable",
      reason: "webgl2_has_no_compute_stage",
    },
  );
});

test("Rust raster protocol matches the TypeScript oracle for odd extents, edges and seed extremes", (t) => {
  const binary = process.env["GART_RASTER_RUST_BINARY"];
  if (!binary) {
    t.skip("set GART_RASTER_RUST_BINARY to a compiled creative-core in the opt-in native lane");
    return;
  }
  const extents = [
    [1, 1, 0],
    [11, 7, 17],
    [16, 16, 0xffffffff],
  ] as const;
  for (const [width, height, seed] of extents) {
    for (const name of ["blur", "feedback", "particles", "reduction"] as const) {
      const args: string[] = ["raster-v1", name, String(width), String(height), String(seed)];
      const reply: SpawnSyncReturns<string> = spawnSync(binary, args, {
        encoding: "utf8",
        timeout: 5000,
      });
      assert.equal(reply.status, 0, reply.stderr);
      const result = JSON.parse(reply.stdout) as {
        version: number;
        passes: { id: string; values: number[] }[];
      };
      assert.equal(result.version, 1);
      const comparison = comparePassReadback(
        reference(fixture(name, width, height), seed),
        result.passes,
      );
      assert.equal(comparison.status, "compared", JSON.stringify(comparison));
      assert.equal(comparison.divergence, null, JSON.stringify(comparison));
    }
  }
  assert.equal(
    spawnSync(binary, ["raster-v1", "blur", "257", "1", "0"], { timeout: 5000 }).status,
    2,
  );
});
