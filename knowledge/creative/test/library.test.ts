import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CardError,
  EXPERIMENTS,
  Library,
  loadLibrary,
  parseCard,
  type Card,
  type Contents,
  type Review,
} from "@generatedart/creative-library";

const real = loadLibrary();
const support = {
  webgpu: {
    source: "one",
    spec: "https://example.invalid/spec",
    full: { chrome: "144", firefox: null, safari: "26" },
    partial: { chrome: "113", firefox: "141", safari: null },
  },
};
const source = (id: string) => ({
  id,
  title: `Work ${id}`,
  authors: "A. Person",
  published: "2020",
  version: null,
  locator: "https://example.invalid/work",
  doi: null,
  rights: { disposition: "cite-only", licence: null },
  checked: { on: "2026-01-01", how: "listing", open: null },
});
const [template] = real.cards;
assert.ok(template);
const card = (id: string, extra: Partial<Card> = {}): Card => ({
  ...template,
  id,
  needs: [],
  versions: [],
  sources: [{ id: "one", role: "definition" }],
  ...extra,
});
const library = (cards: unknown[], extra: Partial<Contents> = {}): Library =>
  new Library({
    cards,
    sources: [source("one"), source("two")],
    reviews: [],
    support,
    ...extra,
  });
const review = (lib: Library, id: string, extra: Partial<Review> = {}): Review => ({
  card: id,
  digest: lib.digest(id),
  reviewer: "someone-else",
  verdict: "approved",
  at: "2026-01-02",
  note: "Checked.",
  ...extra,
});

describe("oracles", () => {
  for (const [id, e] of Object.entries(EXPERIMENTS)) {
    it(`${id} accepts the example and rejects the mistake`, () => {
      e.passes();
      assert.throws(() => {
        e.rejectsBroken();
      }, assert.AssertionError);
    });
  }

  it("exist for exactly the cards that claim to be tested", () => {
    const tested = real.cards.filter((c) => c.implementation.status === "tested").map((c) => c.id);
    assert.deepEqual(tested.sort(), Object.keys(EXPERIMENTS).sort());
  });
});

describe("the published cards", () => {
  it("number at least 24 over at least eight families", () => {
    assert.ok(real.cards.length >= 24);
    assert.ok(new Set(real.cards.map((c) => c.family)).size >= 8);
    const targets = new Set(real.cards.flatMap((c) => c.implementation.targets));
    for (const t of ["canvas", "svg", "p5", "three", "webgl-glsl", "webgpu-wgsl"] as const) {
      assert.ok(targets.has(t), t);
    }
  });

  it("are not presented as reviewed", () => {
    assert.ok(real.query({}).every((h) => h.review === "unreviewed" && h.warnings.length > 0));
    assert.deepEqual(real.query({ approvedOnly: true }), []);
  });

  it("use every source, and say what a listing leaves open", () => {
    const used = new Set(["mdn-bcd", ...real.cards.flatMap((c) => c.sources.map((s) => s.id))]);
    assert.deepEqual(
      real.sources.map((s) => s.id).filter((id) => !used.has(id)),
      [],
    );
    for (const s of real.sources) assert.ok(s.checked.how !== "listing" || s.checked.open !== null);
  });
});

describe("validation", () => {
  const bad: [string, unknown, RegExp][] = [
    ["an unknown property", { ...card("a"), extra: 1 }, /unknown property/],
    ["a missing field", { ...card("a"), oracle: undefined }, /oracle/],
    ["an unknown version", { ...card("a"), schema: "method-card/2" }, /schema/],
    ["no limitations", card("a", { limitations: [] }), /limitations/],
    [
      "history as the only support",
      card("a", { sources: [{ id: "one", role: "history" }] }),
      /history alone/,
    ],
    [
      "a tested card without a runnable check",
      card("a", { oracle: { ...template.oracle, kind: "procedure" } }),
      /executable oracle/,
    ],
    [
      "a version range that covers nothing",
      card("a", {
        versions: [{ library: "x", from: "2.0", before: "2", statement: "s", source: "one" }],
      }),
      /covers no version/,
    ],
  ];
  for (const [name, value, problem] of bad) {
    it(`refuses ${name}`, () => {
      assert.throws(
        () => parseCard(value),
        (e) => e instanceof CardError && problem.test(e.message),
      );
    });
  }

  it("refuses unknown sources, unknown features and duplicates", () => {
    assert.throws(
      () => library([card("a", { sources: [{ id: "x", role: "definition" }] })]),
      CardError,
    );
    assert.throws(() => library([card("a", { needs: ["teleport"] })]), CardError);
    assert.throws(() => library([card("a"), card("a")]), CardError);
  });
});

describe("queries", () => {
  it("keep influence apart from tested work", () => {
    const lib = library([
      card("old", {
        sources: [
          { id: "one", role: "definition" },
          { id: "two", role: "history" },
        ],
      }),
      card("idea", {
        implementation: { status: "specified", targets: ["any"] },
        oracle: { ...template.oracle, kind: "procedure" },
      }),
    ]);
    assert.deepEqual(
      lib.query({ evidence: "tested" }).map((h) => h.card.id),
      ["old"],
    );
    const [idea] = lib.query({}).filter((h) => h.card.id === "idea");
    assert.ok(idea?.warnings.some((w) => /Never run here/.test(w)));
    assert.deepEqual(lib.query({ evidence: "tested" })[0]?.influences, ["Work two"]);
    assert.deepEqual(
      lib.history().map((h) => [h.source.id, h.cards]),
      [["two", ["old"]]],
    );
  });

  it("flag browsers without support, with partial support and with none known", () => {
    const lib = library([card("gpu", { needs: ["webgpu"] })]);
    const ask = (name: "chrome" | "firefox" | "safari", version: string) =>
      lib.query({ browser: { name, version } })[0]?.warnings.join();
    assert.match(ask("chrome", "112") ?? "", /not supported in chrome 112/);
    assert.match(ask("chrome", "143") ?? "", /only partly supported/);
    assert.doesNotMatch(ask("chrome", "144") ?? "", /supported/);
    assert.match(ask("firefox", "999") ?? "", /only partly supported/);
    assert.match(ask("safari", "18.2") ?? "", /not supported/);
  });

  it("warn only about the target that was asked for", () => {
    const old = { name: "chrome", version: "50" } as const;
    const ask = (target: "any" | "webgl-glsl" | "webgpu-wgsl") =>
      real
        .query({ text: "signed distance", target, browser: old })
        .find((h) => h.card.id === "signed-distance-box")
        ?.warnings.filter((w) => /supported/.test(w));
    assert.deepEqual(ask("any"), []);
    assert.deepEqual(ask("webgl-glsl"), ["webgl2 is not supported in chrome 50."]);
    assert.deepEqual(ask("webgpu-wgsl"), ["webgpu is not supported in chrome 50."]);
  });

  it("give the statement for the asked library version, and warn when none was named", () => {
    const ask = (version?: string) => {
      const library = version === undefined ? {} : { library: { name: "p5", version } };
      const [hit] = real.query({ text: "loading assets", family: "p5", ...library });
      assert.equal(hit?.card.id, "p5-asset-loading");
      return hit;
    };
    assert.match(ask("1.11.10").statements.join(), /^Load assets in preload/);
    assert.match(ask("2.4.0").statements.join(), /^preload\(\) was removed/);
    assert.equal(ask().statements.length, 2);
    assert.ok(ask().warnings.some((w) => /differs between library versions/.test(w)));
    for (const [name, count] of [
      ["p5.js", 1],
      ["P5", 1],
      ["three", 0],
    ] as const) {
      const [hit] = real.query({ text: "loading assets", library: { name, version: "2.4.0" } });
      assert.equal(hit?.statements.length, count, name);
      const silent = !hit.warnings.some((w) => /Nothing is recorded/.test(w));
      assert.equal(silent, count === 1, name);
    }
    assert.deepEqual(ask("0.9").statements, []);
    assert.ok(ask("0.9").warnings.some((w) => /Nothing is recorded/.test(w)));
  });
});

describe("review and revocation", () => {
  it("counts an approval only for the exact card and sources that were judged", () => {
    const before = library([card("a")]);
    const reviews = [review(before, "a")];
    const status = (lib: Library) => lib.query({})[0]?.review;
    assert.equal(status(library([card("a")], { reviews })), "approved");
    assert.equal(status(library([card("a", { title: "Changed" })], { reviews })), "outdated");
    const moved = [{ ...source("one"), version: "2" }, source("two")];
    assert.equal(status(library([card("a")], { reviews, sources: moved })), "outdated");
    const code = { a: "x" };
    const judged = [review(library([card("a")], { code }), "a")];
    assert.equal(status(library([card("a")], { reviews: judged, code })), "approved");
    const edited = library([card("a")], { reviews: judged, code: { a: "y" } });
    assert.equal(status(edited), "outdated", "the example or oracle changed");
    const both = [...reviews, review(before, "a", { reviewer: "third", verdict: "disputed" })];
    assert.equal(status(library([card("a")], { reviews: both })), "disputed");
  });

  it("refuses an author who reviews their own card", () => {
    const lib = library([card("a")]);
    const own = review(lib, "a", { reviewer: template.author });
    assert.throws(() => library([card("a")], { reviews: [own] }), /author reviewed/);
  });

  it("withdraws both cards that share a revoked source and leaves the rest", () => {
    const two = [{ id: "two", role: "history" }] as const;
    const lib = library([
      card("a"),
      card("b", { sources: [{ id: "one", role: "definition" }, ...two] }),
      card("c", { sources: [{ id: "two", role: "definition" }] }),
    ]);
    assert.deepEqual(lib.revoke("one"), ["a", "b"]);
    assert.deepEqual(
      lib.query({}).map((h) => h.card.id),
      ["c"],
    );
    assert.deepEqual(lib.history(), []);
    assert.throws(() => lib.revoke("nothing"), CardError);
  });

  it("does the same in the published library", () => {
    const lib = loadLibrary();
    const gone = lib.revoke("abop-1990");
    assert.deepEqual(gone, ["d0l-rewriting", "koch-turtle"]);
    assert.ok(lib.query({ family: "l-systems" }).every((h) => !gone.includes(h.card.id)));
  });
});
