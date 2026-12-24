import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { evaluate, evaluateAll, expectedCollisions, PUBLIC_SEEDS, tasks } from "../src/index.ts";
import type { TaskReport } from "../src/index.ts";

const failures = (r: TaskReport) =>
  r.checks.filter((c) => !c.ok).map((c) => `${c.rule}: ${c.detail ?? ""}`);
const fixture = (name: string) => new URL(`./candidates/${name}`, import.meta.url).href;
// Defects that never return. Give them a short limit so the suite stays quick.
const ENDLESS = new Set(["unbounded-loop", "accepts-equal-moves"]);

describe("algorithm tasks", () => {
  const jobs = tasks.flatMap((t) => [
    { task: t.id, candidate: { kind: "reference" as const }, options: { timeoutMs: 60_000 } },
    ...Object.keys(t.defects).map((name) => ({
      task: t.id,
      candidate: { kind: "defect" as const, name },
      options: { timeoutMs: ENDLESS.has(name) ? 5_000 : 60_000 },
    })),
  ]);
  let reports: TaskReport[] = [];
  before(async () => {
    reports = await evaluateAll(jobs);
  });

  it("there are at least twelve, each with a contract, a document and three defects", () => {
    assert.ok(tasks.length >= 12);
    assert.equal(new Set(tasks.map((t) => t.id)).size, tasks.length);
    const docs = readFileSync(new URL("../docs/methods.md", import.meta.url), "utf8");
    for (const t of tasks) {
      assert.ok(Object.keys(t.defects).length >= 3, t.id);
      assert.ok(docs.includes(`\`${t.id}\``), `${t.id} is undocumented`);
    }
  });
  jobs.forEach((job, i) => {
    const name = job.candidate.kind === "defect" ? job.candidate.name : null;
    it(name === null ? `${job.task}: the library passes` : `${job.task}: rejects ${name}`, () => {
      const r = reports[i]!;
      if (name === null) assert.deepEqual([r.outcome, failures(r)], ["pass", []]);
      else if (ENDLESS.has(name)) assert.equal(r.outcome, "timeout");
      // The oracle must see the fault itself. A crash would prove less.
      else assert.equal(r.outcome, "fail", JSON.stringify(r));
    });
  });
});

describe("variation", () => {
  it("uses at least 32 distinct seeds", () => {
    assert.ok(new Set(PUBLIC_SEEDS).size >= 32);
  });
  it("a constant work fails when variation is required and passes when it is deliberate", async () => {
    const candidate = { kind: "module" as const, url: fixture("fixed-composition.ts") };
    const [varies, fixed] = await Promise.all([
      evaluate("poisson-disk", candidate),
      evaluate("poisson-disk", candidate, { intent: "fixed" }),
    ]);
    assert.deepEqual([varies.outcome, failures(varies)], ["fail", ["varies-with-seed: 1 of 32"]]);
    assert.deepEqual(
      [fixed.outcome, fixed.variation?.distinct, fixed.variation?.judged],
      ["pass", 1, false],
    );
  });
  it("gives the birthday estimate for shared 32-bit seeds", () => {
    assert.equal(expectedCollisions(2, 1), 0.5);
    assert.ok(Math.abs(expectedCollisions(10_000, 32) - 0.01164) < 1e-5);
  });
});

describe("correct alternatives", () => {
  for (const task of ["normal-variates", "voronoi"]) {
    it(`${task}: another correct method passes`, async () => {
      const r = await evaluate(task, { kind: "module", url: fixture("alternatives.ts") });
      assert.deepEqual([r.outcome, failures(r)], ["pass", []]);
    });
  }
});

describe("runner", () => {
  it("reports missing functions, crashes and memory exhaustion without passing", async () => {
    const run = (name: string, task = "seeded-prng") =>
      evaluate(task, { kind: "module", url: fixture(name) }, { timeoutMs: 15_000, memoryMb: 96 });
    const [missing, absent, throws, greedy] = await Promise.all([
      run("fixed-composition.ts"),
      run("no-such-file.ts"),
      run("broken.ts"),
      run("broken.ts", "l-system"),
    ]);
    assert.equal(missing.outcome, "error");
    assert.equal(absent.outcome, "error");
    assert.equal(throws.outcome, "fail");
    assert.ok(failures(throws).some((f) => f.startsWith("does-not-throw")));
    assert.equal(greedy.outcome, "error");
    assert.match(failures(greedy).join(), /memory/);
  });
  it("withholds counterexamples for private seeds", async () => {
    const seeds = Array.from({ length: 32 }, (_, i) => 900_000 + i * 17);
    const r = await evaluate(
      "poisson-disk",
      { kind: "defect", name: "radius-too-small" },
      { seeds, withholdDetails: true },
    );
    assert.equal(r.outcome, "fail");
    assert.ok(failures(r).every((f) => f.endsWith(": withheld")));
    assert.doesNotMatch(JSON.stringify(r), /9000|9001/);
    const absent = await evaluate(
      "poisson-disk",
      { kind: "module", url: fixture("seed-900017.ts") },
      { seeds, withholdDetails: true },
    );
    assert.deepEqual([absent.outcome, failures(absent)], ["error", ["runs: withheld"]]);
  });
});

describe("reference vectors", () => {
  it("are what the Python program computes", (t) => {
    const script = fileURLToPath(new URL("../reference/make_vectors.py", import.meta.url));
    assert.ok(existsSync(script));
    const run = spawnSync("python3", ["-I", script, "--check"], { encoding: "utf8" });
    if (run.error) {
      t.skip("python3 is unavailable");
      return;
    }
    assert.equal(run.status, 0, run.stderr);
  });
});
