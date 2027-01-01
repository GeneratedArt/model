import assert from "node:assert/strict";
import { test } from "node:test";
import {
  checkLifecycle,
  initial,
  lowerQuality,
  nativeProjects,
  simulate,
  type Workload,
} from "../src/workload.ts";
import { runNativeKernels } from "../src/run-kernels.ts";
import { sculptureFixture } from "../src/sculpture.ts";

const base: Workload = {
  version: 1,
  seed: 2027,
  count: 16,
  width: 96,
  height: 64,
  fixedHz: 60,
  ticks: 48,
};
for (const [width, height] of [
  [96, 64],
  [192, 128],
] as const) {
  for (const count of [16, 64, 256]) {
    test(`reference workload ${width} × ${height} × ${count}`, () => {
      const fixture = { ...base, width, height, count };
      const last = { tick: 47, xPixels: 11, yPixels: 38 };
      const start = { tick: 0, xPixels: 41, yPixels: 12 };
      const proposed = nativeProjects(fixture);
      assert.equal(proposed.evidence.executed, null);
      const played = simulate(fixture, [last, start]);
      assert.equal(played.digest, simulate(fixture, [start, last]).digest);
      assert.equal(played.particles.length, count);
      const [first] = played.particles;
      assert.ok(first);
      assert.equal(first.x, 2816);
      assert.equal(first.y, 9728);
      const replay = nativeProjects(fixture, [last, start]);
      assert.deepEqual(replay.replay, [start, last]);
      assert.notEqual(replay.replayDigest, proposed.replayDigest);
      assert.match(replay.cpp["main.cpp"], /case 47u: state.tick\(true, 11, 38\);/u);
      assert.deepEqual(played.particles.slice(1), simulate(fixture, []).particles.slice(1));
      assert.ok(
        played.particles.every(
          ({ x, y }) => x >= 0 && x < width * 256 && y >= 0 && y < height * 256,
        ),
      );
    });
  }
}

for (const lane of ["cpp", "rust"] as const) {
  test(lane + " CPU kernel matches every fixed-point reference across repeated runs", (context) => {
    const report = runNativeKernels(lane);
    if (report.status !== "observed") {
      context.skip(report.reason);
      return;
    }
    assert.equal(report.gpu, "unqualified");
    assert.deepEqual(
      report.runs.map(({ kind }) => kind),
      ["cold", "repeat", "repeat"],
    );
    assert.ok(
      report.runs.every(({ cases }) => cases.length === 6 && cases.every(({ exact }) => exact)),
    );
  });
}

test("independent unsigned stream and signed subpixel update", () => {
  const fixture = { ...base, seed: 0 };
  const next = initial(fixture)[0];
  assert.ok(next);
  assert.equal(next.x, 21343);
  assert.equal(next.y, 10546);
  const single = simulate({ ...fixture, ticks: 1 }, []).particles[0];
  assert.ok(single);
  assert.equal(single.x, (next.x + next.vx + base.width * 256) % (base.width * 256));
  assert.equal(single.y, (next.y + next.vy + base.height * 256) % (base.height * 256));
  assert.throws(
    () =>
      simulate(fixture, [
        { tick: 1, xPixels: 1, yPixels: 1 },
        { tick: 1, xPixels: 2, yPixels: 1 },
      ]),
    /invalid_native_input/u,
  );
  assert.throws(
    () => initial({ ...fixture, count: 200_000, ticks: 1000 }),
    /invalid_native_workload/u,
  );
  assert.equal(lowerQuality(base, "density").workload.count, 8);
  assert.equal(lowerQuality(base, "resolution").workload.width, 48);
  assert.equal(lowerQuality(base, "resolution").requiresApproval, true);
});

test("the native sculpture payload uses one mesh with stable IDs and seed-dependent heights", () => {
  const first = sculptureFixture(2027, 64);
  const next = sculptureFixture(2028, 64);
  assert.equal(first.meshCount, 1);
  assert.equal(first.instances.length, 64);
  assert.deepEqual(
    first.instances.map(({ id }) => id),
    next.instances.map(({ id }) => id),
  );
  assert.notEqual(first.digest, next.digest);
  assert.equal(first.evidence.nativeHost, "unqualified");
});

test("lifecycle observations reject stale resources, early disposal and invalid resize", () => {
  const events = [
    { type: "start", generation: 1 },
    { type: "resize", generation: 1, width: 64, height: 64 },
    { type: "lost", generation: 1 },
    { type: "restore", generation: 2 },
    { type: "draw", generation: 2, width: 64, height: 64 },
    { type: "stop", generation: 2 },
  ] as const;
  assert.deepEqual(checkLifecycle(events), { failures: [], restores: 1 });
  assert.deepEqual(
    checkLifecycle(events.slice(0, -1)).failures.map(({ code }) => code),
    ["resources_not_disposed"],
  );
  assert.deepEqual(
    checkLifecycle([
      ...events,
      { type: "draw", generation: 2, width: 16, height: 16 },
    ]).failures.map(({ code }) => code),
    ["stale_generation_or_inactive"],
  );
  assert.deepEqual(
    checkLifecycle([
      events[0],
      { type: "resize", generation: 1, width: 0, height: 64 },
      { type: "stop", generation: 1 },
    ]).failures.map(({ code }) => code),
    ["invalid_viewport"],
  );
});
