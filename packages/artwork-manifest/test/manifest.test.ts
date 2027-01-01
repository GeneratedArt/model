import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { ContractError } from "@generatedart/contracts";
import {
  compareRasters,
  gaFirst8,
  intentDigest,
  judgeReplay,
  lineageProblems,
  manifestDigest,
  manifestProblems,
  parseManifest,
  rasterDigest,
  recipeDigest,
  rightsSnapshot,
  sampleDigest,
  serializeManifest,
  tokenIdentity,
  validateManifest,
  verifyBundle,
} from "../src/index.ts";
import type { ArtworkManifest, ReplayObservation } from "../src/index.ts";
import type { RightsGraph } from "@generatedart/rights";
import { buildFixtures, reseal } from "./make-fixtures.ts";

const file = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const NAMES = [
  "frozen",
  "bounded",
  "interactive",
  "variable",
  "released",
  "minted",
  "corrected",
] as const;
type FixtureName = (typeof NAMES)[number];
const load = (name: FixtureName) => parseManifest(file(`../fixtures/valid/${name}.json`));

function setPointer(target: unknown, pointer: string, value: unknown): void {
  const keys = pointer.slice(1).split("/");
  const last = keys.pop()!;
  const parent = keys.reduce((o, k) => (o as Record<string, unknown>)[k], target);
  (parent as Record<string, unknown>)[last] = value;
}

const observe = (m: ArtworkManifest, over: Partial<ReplayObservation> = {}): ReplayObservation => {
  const r = m.reproducibility;
  return {
    recipeDigest: recipeDigest(m),
    environment: m.outputs[0]!.environment,
    externalInputs: m.externalInputs.map((x) => x.name),
    frames:
      r.class === "frozen" || r.class === "bounded-visual"
        ? r.checkpoints.map((c) => ({ ...c, changedPixelRatio: null }))
        : [],
    traceDigest: r.class === "interactive" ? r.traceDigest : null,
    states: r.class === "interactive" ? structuredClone(r.checkpoints) : [],
    invariants: r.class === "variable" ? r.invariants.map(({ id }) => ({ id, held: true })) : [],
    variation: r.class === "variable" ? { samples: 32, distinct: 32 } : null,
    ...over,
  };
};

describe("fixtures", () => {
  it("are valid, canonical and reproducible", () => {
    const built = buildFixtures();
    for (const name of NAMES) {
      const m = load(name);
      assert.deepEqual(manifestProblems(m), []);
      assert.equal(serializeManifest(m), file(`../fixtures/valid/${name}.json`));
      assert.deepEqual(m, built[name]);
    }
  });

  it("refuses a downgrade and refuses placeholder fixture hashes as file evidence", () => {
    const manifest = load("frozen");
    assert.throws(() => serializeManifest(manifest, 0), /only version 1/u);
    assert.deepEqual(verifyBundle(manifest, new Map()), {
      status: "refused",
      reason: "file_set_differs",
    });
    const files = new Map(
      manifest.bundle.files.map(({ path, byteLength }) => [path, new Uint8Array(byteLength)]),
    );
    assert.deepEqual(verifyBundle(manifest, files), {
      status: "refused",
      reason: "file_bytes_differ",
    });
    assert.equal(serializeManifest(manifest), file("../fixtures/valid/frozen.json"));
  });

  const cases = JSON.parse(file("../fixtures/invalid.json")) as {
    name: string;
    base: FixtureName;
    set: Record<string, unknown>;
    path: string;
    keepSeals?: boolean;
  }[];
  for (const c of cases) {
    it(`rejects ${c.name}`, () => {
      const m = load(c.base);
      for (const [pointer, value] of Object.entries(c.set)) setPointer(m, pointer, value);
      const problems = manifestProblems(c.keepSeals ? m : reseal(m));
      assert.ok(
        problems.some((p) => p.path === c.path || p.path.startsWith(`${c.path}/`)),
        JSON.stringify(problems),
      );
      if (c.path !== "") assert.ok(problems.every((p) => p.path === "" || p.path.startsWith("/")));
      assert.throws(() => validateManifest(m), ContractError);
    });
  }

  it("agree with digests recomputed in Python", (t) => {
    const golden = JSON.parse(file("../fixtures/digests.json")) as Record<string, unknown>;
    for (const name of NAMES) {
      const m = load(name);
      assert.deepEqual(
        {
          recipe: recipeDigest(m),
          intent: intentDigest(m),
          sample: sampleDigest(m),
          token: tokenIdentity(m),
          manifest: manifestDigest(m),
        },
        golden[name],
      );
    }
    const dir = fileURLToPath(new URL("../fixtures/valid", import.meta.url));
    const run = spawnSync(
      "python3",
      ["-I", fileURLToPath(new URL("../reference/digests.py", import.meta.url)), dir],
      { encoding: "utf8" },
    );
    if (run.error) {
      t.skip("python3 is unavailable");
      return;
    }
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), golden);
  });

  it("are checked in time that grows with their size", () => {
    const m = load("minted");
    m.artwork.title = "a".repeat(80);
    const files = Array.from({ length: 2000 }, (_, i) => ({
      ...m.bundle.files[1]!,
      path: `src/part-${i}.js`,
    }));
    m.bundle.files.push(...files);
    m.verification = Array.from({ length: 2000 }, () => ({ ...m.verification[0]! }));
    reseal(m);
    const started = performance.now();
    assert.deepEqual(manifestProblems(m), []);
    m.bundle.files[1]!.mediaType = `text/${"a".repeat(200_000)}`;
    assert.equal(manifestProblems(m)[0]?.path, "/bundle/files/1/mediaType");
    assert.ok(performance.now() - started < 5000);
  });

  it("match the generated types", () => {
    const run = spawnSync(
      process.execPath,
      [fileURLToPath(new URL("../scripts/gen-types.mjs", import.meta.url)), "--check"],
      { encoding: "utf8" },
    );
    assert.equal(run.status, 0, run.stderr);
  });
});

describe("parsing", () => {
  const text = file("../fixtures/valid/frozen.json");
  const rejects = (input: string, code: string) => {
    assert.throws(
      () => parseManifest(input),
      (e) => e instanceof ContractError && e.code === code,
    );
  };
  it("fails closed", () => {
    rejects("{", "invalid_json");
    rejects(text.trimEnd(), "not_canonical");
    rejects(text.replace('{"artwork"', '{ "artwork"'), "not_canonical");
    rejects(
      text.replace('"schemaVersion":1', '"schemaVersion":1,"schemaVersion":1'),
      "not_canonical",
    );
    rejects(text.replace("0.35", "0.350"), "not_canonical");
    rejects(text.replace('"schemaVersion":1', '"schemaVersion":2'), "unsupported_version");
  });
  it("refuses negative zero, which canonical bytes would hide", () => {
    const m = load("frozen");
    setPointer(m, "/parameters/1/value", -0);
    assert.ok(manifestProblems(reseal(m)).some((p) => p.path === "/parameters/1/value"));
  });
});

describe("digests", () => {
  const changes: Record<string, (m: ArtworkManifest) => void> = {
    dependency: (m) => (m.dependencies[0]!.version = "1.11.12"),
    "library bytes": (m) => (m.bundle.files[2]!.digest = `sha256:${"0".repeat(64)}`),
    parameter: (m) => (m.parameters[0]!.value = 121),
    "seed mapping": (m) => (m.seed.mapping = "artist-defined/other"),
    "random stream": (m) => (m.seed.streams[2]!.algorithm = "simplex"),
    "renderer revision": (m) => (m.runtime.renderer.revision = "other"),
    "pixel ratio": (m) => (m.frame.devicePixelRatio = 2),
    "capture frame": (m) => (m.frame.clock.captureFrames = [1, 30]),
  };
  for (const [name, change] of Object.entries(changes)) {
    it(`a changed ${name} changes the recipe and intent, not the token`, () => {
      const before = load("minted"),
        after = load("minted");
      change(after);
      assert.notEqual(recipeDigest(after), recipeDigest(before));
      assert.notEqual(intentDigest(after), intentDigest(before));
      assert.equal(tokenIdentity(after), tokenIdentity(before));
    });
  }
  it("re-encoding an output changes neither recipe nor token identity", () => {
    const before = load("minted"),
      after = load("minted");
    after.outputs[0]!.encodedDigest = `sha256:${"9".repeat(64)}`;
    assert.equal(recipeDigest(after), recipeDigest(before));
    assert.equal(tokenIdentity(after), tokenIdentity(before));
    assert.notEqual(manifestDigest(after), manifestDigest(before));
  });
  it("one approval covers every token, and nothing else about the work", () => {
    const [released, minted] = [load("minted"), load("minted")];
    released.status = "released";
    released.token = released.mint = null;
    released.seed.source = "sample";
    // Another token: a new hash, a new seed and so new pixels.
    const hash = `0x${"12345678".repeat(8)}`;
    minted.token = { tokenId: "7", tokenHash: hash };
    minted.seed.input = hash;
    minted.seed.seed32 = gaFirst8(hash);
    assert.ok(minted.reproducibility.class === "frozen");
    minted.reproducibility.checkpoints[0]!.rgbaDigest = `sha256:${"7".repeat(64)}`;
    minted.outputs[0]!.rgbaDigest = `sha256:${"7".repeat(64)}`;
    minted.verification = [];
    assert.equal(intentDigest(minted), intentDigest(released));
    assert.notEqual(recipeDigest(minted), recipeDigest(released));
    assert.deepEqual(manifestProblems(minted), [], "the approval still stands");
    minted.reproducibility.checkpoints[0]!.frame = 1;
    assert.notEqual(intentDigest(minted), intentDigest(released));
  });
  it("an approved sample cannot be swapped for another", () => {
    const swaps: ((m: ArtworkManifest) => void)[] = [
      (m) => {
        assert.ok(m.reproducibility.class === "frozen");
        m.reproducibility.checkpoints[0]!.rgbaDigest = `sha256:${"7".repeat(64)}`;
      },
      (m) => {
        m.seed.input = `0x${"12345678".repeat(8)}`;
        m.seed.seed32 = 0x12345678;
      },
      (m) => (m.intentApproval.sampleDigest = null),
    ];
    for (const swap of swaps) {
      const m = load("frozen");
      const intent = intentDigest(m);
      swap(m);
      assert.equal(intentDigest(m), intent);
      assert.ok(manifestProblems(m).some((p) => p.path === "/intentApproval/sampleDigest"));
    }
  });
  it("a fixed seed and its pixels are part of what was approved", () => {
    const fixed = () => {
      const m = load("minted");
      m.seed.source = "fixed";
      return m;
    };
    const [seed, pixels] = [fixed(), fixed()];
    seed.seed.input = `0x${"0".repeat(64)}`;
    assert.ok(pixels.reproducibility.class === "frozen");
    pixels.reproducibility.checkpoints[0]!.rgbaDigest = `sha256:${"7".repeat(64)}`;
    assert.notEqual(intentDigest(seed), intentDigest(fixed()));
    assert.notEqual(intentDigest(pixels), intentDigest(fixed()));
  });
  it("listing order does not matter", () => {
    const m = load("frozen"),
      shuffled = load("frozen");
    shuffled.bundle.files.reverse();
    shuffled.parameters.reverse();
    shuffled.seed.streams.reverse();
    assert.equal(recipeDigest(shuffled), recipeDigest(m));
    assert.deepEqual(manifestProblems(shuffled), []);
  });
  it("tokens that share a seed prefix keep separate identities", () => {
    const a = load("minted"),
      b = load("minted");
    const other = `${a.token!.tokenHash.slice(0, 10)}${"0".repeat(56)}`;
    b.token!.tokenHash = other;
    b.seed.input = other;
    reseal(b);
    assert.deepEqual(manifestProblems(b), []);
    assert.equal(a.seed.seed32, b.seed.seed32);
    assert.notEqual(tokenIdentity(a), tokenIdentity(b));
    assert.notEqual(recipeDigest(a), recipeDigest(b));
  });
  it("raster digests include the dimensions", () => {
    const pixels = new Uint8Array(32);
    assert.notEqual(rasterDigest(4, 2, pixels), rasterDigest(2, 4, pixels));
    assert.throws(() => rasterDigest(3, 3, pixels), RangeError);
  });
});

describe("historical seed mapping", () => {
  it("keeps the product's behaviour, quirks included", () => {
    for (const [input, seed] of [
      ["0xdeadbeefcafebabe", 0xdeadbeef],
      ["0xDEADBEEF", 0xdeadbeef],
      ["0xab", 0xab],
      ["0x", 0],
      ["0xpreview", 0],
      ["0x12zz5678", 0x12],
      ["deadbeef", 0xdeadbeef],
      ["0xffffffff", 0xffffffff],
    ] as const)
      assert.equal(gaFirst8(input), seed, input);
  });
});

describe("lineage", () => {
  it("accepts a correction that keeps the token", () => {
    assert.deepEqual(lineageProblems([load("minted"), load("corrected")]), []);
  });
  it("rejects missing, altered and token-changing parents", () => {
    const minted = load("minted"),
      corrected = load("corrected");
    const rules = (...ms: ArtworkManifest[]) => lineageProblems(ms).map((p) => p.rule);
    assert.deepEqual(rules(corrected), ["parent is missing"]);
    const altered = structuredClone(minted);
    altered.artwork.title = "Another title";
    assert.deepEqual(rules(altered, corrected), ["parent has changed"]);
    const moved = structuredClone(corrected);
    moved.token!.tokenId = "8";
    assert.deepEqual(rules(minted, moved), ["changes the token identity"]);
    const change = (edit: (m: ArtworkManifest) => void) => {
      const m = structuredClone(corrected);
      edit(m);
      return rules(minted, m);
    };
    const other = `sha256:${"7".repeat(64)}`;
    assert.deepEqual(
      change((m) => (m.artwork.projectId = "project-other")),
      ["supersedes another project"],
    );
    assert.deepEqual(
      change((m) => (m.artwork.artistId = "artist-other")),
      ["supersedes another artist"],
    );
    assert.deepEqual(
      change((m) => (m.provenance.evidenceClass = "observed")),
      ["supersedes another class of evidence"],
    );
    assert.deepEqual(
      change((m) => (m.provenance.createdAt = "2025-01-01T00:00:00.000Z")),
      ["is older than its parent"],
    );
    assert.deepEqual(
      change((m) => (m.mint!.transaction = `0x${"44".repeat(32)}`)),
      ["changes the mint"],
    );
    const slightlyLater = "2026-01-01T00:00:00.001Z";
    assert.deepEqual(
      change((m) => (m.intentApproval.approvedAt = slightlyLater)),
      ["changes the approval of a minted work"],
    );
    // Before minting, a new example needs new evidence and a new time.
    const [first, second] = [load("released"), load("released")];
    second.id = "art_synthetic-released-again";
    second.provenance.parents = [
      { manifestId: first.id, digest: manifestDigest(first), relation: "supersedes" },
    ];
    second.intentApproval.sampleDigest = other;
    assert.deepEqual(rules(first, second), ["changes the approved sample"]);
    second.intentApproval.approvedAt = slightlyLater;
    second.provenance.createdAt = slightlyLater;
    assert.deepEqual(rules(first, second), ["changes the approved sample"]);
    second.intentApproval.evidenceDigest = other;
    assert.deepEqual(rules(first, second), []);
    assert.deepEqual(rules(minted, minted), ["manifest identifiers repeat"]);
  });
});

describe("replay", () => {
  const judge = (m: ArtworkManifest, over: Partial<ReplayObservation> = {}) => {
    const { outcome, reasons } = judgeReplay(m, observe(m, over));
    return `${outcome}:${reasons.join(",")}`;
  };
  const wrong = [
    { frame: 0, rgbaDigest: "sha256:x", changedPixelRatio: 0.5 },
    { frame: 30, rgbaDigest: "sha256:x", changedPixelRatio: 0.5 },
  ];

  it("each class passes its own promise", () => {
    for (const name of NAMES) assert.equal(judge(load(name)), "pass:");
  });
  it("rejects an undeclared external input in every class", () => {
    for (const name of NAMES) {
      const m = load(name);
      const seen = [...m.externalInputs.map((x) => x.name), "network:font"];
      assert.equal(judge(m, { externalInputs: seen }), "fail:undeclared_external_input");
    }
  });
  it("rejects a replay of another recipe", () => {
    assert.equal(judge(load("frozen"), { recipeDigest: "sha256:x" }), "fail:recipe_differs");
  });
  it("frozen fails on any pixel, but only where the promise applies", () => {
    const m = load("frozen");
    assert.equal(judge(m, { frames: wrong }), "fail:pixels_differ");
    const environment = { ...m.outputs[0]!.environment, engineVersion: "synthetic-2" };
    assert.equal(judge(m, { frames: wrong, environment }), "inconclusive:environment_differs");
    assert.equal(judge(m, { environment }), "pass:");
    assert.equal(judge(m, { frames: [] }), "inconclusive:frame_missing");
  });
  it("bounded-visual applies the declared limits and never assumes a measurement", () => {
    const m = load("bounded");
    const at = (changedPixelRatio: number | null) =>
      judge(m, { frames: wrong.map((f) => ({ ...f, changedPixelRatio })) });
    assert.equal(at(0.01), "pass:");
    assert.equal(at(0.0101), "fail:outside_tolerance");
    for (const share of [null, NaN, -0.1, 1.1, Infinity])
      assert.equal(at(share), "inconclusive:difference_not_measured");
  });
  it("a result reported twice must hold both times", () => {
    const twice = (name: FixtureName) => {
      const m = load(name);
      return judge(m, { frames: [...observe(m).frames, ...wrong] });
    };
    assert.equal(twice("frozen"), "fail:pixels_differ");
    assert.equal(twice("bounded"), "fail:outside_tolerance");
    const m = load("interactive");
    const states = observe(m).states;
    const other = states.map((s) => ({ ...s, stateDigest: "x" }));
    assert.equal(judge(m, { states: [...states, ...other] }), "fail:state_differs");
    const v = load("variable");
    const { invariants } = observe(v);
    const broken = invariants.map((i) => ({ ...i, held: false }));
    assert.equal(judge(v, { invariants: [...invariants, ...broken] }), "fail:invariant_broken");
  });
  it("interactive ignores pixels and checks state", () => {
    const m = load("interactive");
    assert.equal(judge(m, { frames: wrong }), "pass:");
    assert.equal(judge(m, { states: [] }), "inconclusive:state_missing");
    assert.equal(judge(m, { traceDigest: "sha256:x" }), "fail:trace_differs");
    assert.equal(judge(m, { traceDigest: null }), "inconclusive:trace_not_measured");
    assert.equal(
      judge(m, {
        states: [
          { event: 0, stateDigest: "x" },
          { event: 5, stateDigest: "x" },
        ],
      }),
      "fail:state_differs",
    );
  });
  it("variable tests invariants and variation, never sameness", () => {
    const m = load("variable");
    assert.equal(judge(m, { frames: wrong }), "pass:");
    assert.equal(
      judge(m, { invariants: [{ id: "horizon-row", held: false }] }),
      "fail:invariant_broken",
    );
    const empty = load("variable");
    assert.ok(empty.reproducibility.class === "variable");
    // The schema forbids this, but a caller may not have validated.
    (empty.reproducibility.invariants as unknown[]) = [];
    empty.reproducibility.expectedVariation = null;
    assert.equal(judge(empty), "inconclusive:nothing_promised");
    assert.equal(judge(m, { invariants: [] }), "inconclusive:invariant_not_checked");
    assert.equal(
      judge(m, { variation: { samples: 32, distinct: 1 } }),
      "fail:too_little_variation",
    );
    for (const variation of [
      null,
      { samples: NaN, distinct: 32 },
      { samples: 32, distinct: NaN },
      { samples: 31, distinct: 31 },
    ])
      assert.equal(judge(m, { variation }), "inconclusive:variation_not_measured");
  });
  it("a frozen frame has one picture, also without a checkpoint", () => {
    const m = load("frozen");
    const first = { ...m.outputs[0]!, name: "late-a", frame: 77 };
    m.outputs.push(first, { ...first, name: "late-b" });
    assert.deepEqual(manifestProblems(reseal(m)), []);
    m.outputs.at(-1)!.rgbaDigest = `sha256:${"7".repeat(64)}`;
    assert.deepEqual(
      manifestProblems(m).map((p) => p.rule),
      ["differs from another output of this frame"],
    );
    const change = (edit: (o: ArtworkManifest["outputs"][number]) => void) => {
      const other = structuredClone(m);
      edit(other.outputs.at(-1)!);
      return manifestProblems(reseal(other));
    };
    assert.deepEqual(
      change((o) => (o.mediaType = "image/jpeg")),
      [],
      "a lossy copy",
    );
    assert.deepEqual(
      change((o) => (o.environment = { ...o.environment, engineVersion: "0" })),
      [],
      "another machine",
    );
    const loose = structuredClone(m);
    for (const o of loose.outputs.slice(-2)) o.frame = null;
    assert.deepEqual(manifestProblems(reseal(loose)), [], "no stated frame");
    const elsewhere = load("frozen");
    elsewhere.outputs[0]!.rgbaDigest = `sha256:${"7".repeat(64)}`;
    elsewhere.outputs[0]!.environment = {
      ...elsewhere.outputs[0]!.environment,
      engineVersion: "0",
    };
    assert.deepEqual(manifestProblems(reseal(elsewhere)), [], "promised for one machine only");
  });
  it("measures raster differences", () => {
    // Five colors, so one is the ground and four are drawn.
    const a = Uint8Array.from({ length: 20 }, (_, i) => i),
      b = a.slice();
    b[5] = 10;
    assert.deepEqual(compareRasters(a, b, 4), { changedPixelRatio: 0.25, largestDelta: 5 });
    assert.deepEqual(compareRasters(a, b, 5), { changedPixelRatio: 0, largestDelta: 5 });
    const buffer = Buffer.from(a);
    assert.deepEqual(compareRasters(buffer, b, 4), compareRasters(a, b, 4));
    assert.deepEqual([...buffer], [...a], "the input is not touched");
    assert.throws(() => compareRasters(a, b.slice(4), 0), RangeError);
    // Two marks on a ground of 98. Losing one is half of the work, not one in a hundred.
    const marked = new Uint8Array(400);
    marked.fill(255, 0, 8);
    const missing = marked.slice();
    missing.fill(0, 0, 4);
    assert.equal(compareRasters(marked, missing, 4).changedPixelRatio, 0.5);
    assert.equal(compareRasters(new Uint8Array(400), marked, 4).changedPixelRatio, 1);
  });
});

describe("rights", () => {
  const graph = JSON.parse(
    readFileSync(
      new URL("../../../governance/rights/fixtures/synthetic-gallery.graph.json", import.meta.url),
      "utf8",
    ),
  ) as RightsGraph;
  const release = (subject: string, at = "2026-03-01T00:00:00.000Z") => {
    const m = load("released");
    // The work's node in the rights graph carries the project ID.
    const id = m.artwork.projectId;
    const named = JSON.parse(
      JSON.stringify(graph).replaceAll(`"${subject}"`, `"${id}"`),
    ) as RightsGraph;
    m.rights = rightsSnapshot(named, id, at);
    m.provenance.createdAt = at;
    return reseal(m);
  };
  it("permits release only with display rights, and keeps what each use owes", () => {
    const m = release("out-lattice");
    assert.deepEqual(manifestProblems(m), []);
    const owed = (purpose: string) =>
      m.rights.uses.find((u) => u.purpose === purpose)!.obligations.map((o) => o.kind);
    assert.ok(owed("display").includes("attribution"));
    assert.ok(owed("commercial").includes("condition"));
    assert.ok(manifestProblems(release("out-unknown")).some((p) => p.path === "/rights/uses"));
    assert.ok(manifestProblems(release("nobody")).some((p) => p.path === "/rights/uses"));
  });
  it("does not release on a decision that has run out", () => {
    const m = release("out-lattice");
    m.rights.uses.find((u) => u.purpose === "display")!.validUntil = "2026-04-01T00:00:00.000Z";
    assert.deepEqual(manifestProblems(m), []);
    m.provenance.createdAt = "2026-08-01T00:00:00.000Z";
    assert.deepEqual(
      manifestProblems(m).map((p) => p.path),
      ["/rights/uses"],
    );
  });
});
