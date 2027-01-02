import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "../../../packages/contracts/src/index.ts";
import {
  eligibleMethods,
  EXPERIMENTS,
  Library,
  loadLibrary,
  reviewInventory,
  type Contents,
} from "../src/index.ts";

test("the deterministic audit sample and the family review counts describe the current library", () => {
  const library = loadLibrary();
  const ordered = [...library.cards]
    .sort((a, b) => sha256(`audit-v1:${a.id}`).localeCompare(sha256(`audit-v1:${b.id}`)))
    .slice(0, 10);
  assert.equal(ordered.length, 10);
  for (const card of ordered) {
    for (const entry of card.sources) {
      const source = library.sources.find(({ id }) => id === entry.id);
      assert.ok(source?.locator);
      if (source.checked.how === "listing") assert.ok(source.checked.open);
    }
    const example = EXPERIMENTS[card.id];
    if (card.implementation.status === "tested") {
      assert.ok(example);
      example.passes();
      assert.throws(() => example.rejectsBroken());
    }
  }
  const audit = reviewInventory(library);
  assert.ok(audit.length >= 8);
  assert.equal(
    audit.reduce((sum, row) => sum + row.total, 0),
    library.cards.length,
  );
  assert.equal(
    audit.reduce((sum, row) => sum + row.approved, 0),
    0,
  );
  assert.deepEqual(eligibleMethods(library, { target: "svg" }), []);
});

test("an independently tested historical lead cannot authorize a technical retrieval", () => {
  const base = loadLibrary();
  const card = base.cards.find(({ id }) => id === "svg-arc");
  assert.ok(card);
  const source = {
    id: "sample-source",
    title: "Synthetic reference",
    authors: "Fixture author",
    published: "2026",
    version: "1",
    locator: "https://example.invalid/fixture",
    doi: null,
    rights: { disposition: "cite-only", licence: null },
    checked: { on: "2026-01-01", how: "listing", open: "Fixture verifies listing only." },
  };
  const mk = (role: "history" | "definition", how: "listing" | "page-read") => {
    const seed: Contents = {
      cards: [
        {
          ...card,
          needs: [],
          sources:
            role === "history"
              ? [
                  { id: source.id, role },
                  { id: "unchecked-method", role: "definition" },
                ]
              : [{ id: source.id, role }],
        },
      ],
      sources: [
        { ...source, checked: { ...source.checked, how } },
        { ...source, id: "unchecked-method" },
      ],
      support: {},
      reviews: [],
      code: { [card.id]: "test-oracle" },
    };
    const library = new Library(seed);
    const review = {
      card: card.id,
      digest: library.digest(card.id),
      reviewer: "independent-fixture-reader",
      verdict: "approved",
      at: "2026-02-01",
      note: "Synthetic review fixture.",
    };
    return new Library({ ...seed, reviews: [review] });
  };
  assert.deepEqual(eligibleMethods(mk("history", "page-read"), { target: "svg" }), []);
  assert.deepEqual(eligibleMethods(mk("definition", "listing"), { target: "svg" }), []);
  const checked = mk("definition", "page-read");
  assert.deepEqual(
    eligibleMethods(checked, { target: "svg" }).map(({ card }) => card.id),
    [card.id],
  );
  assert.deepEqual(checked.revoke(source.id), [card.id]);
  assert.deepEqual(eligibleMethods(checked), []);
  assert.equal(reviewInventory(checked)[0]?.withdrawn, 1);
});

test("optional target cards inherit the requested browser capability gate", () => {
  const snapshot = loadLibrary();
  const card = snapshot.cards.find(({ id }) => id === "gradient-noise");
  const source = snapshot.sources[0];
  assert.ok(card && source);
  const technical = { ...source, checked: { ...source.checked, how: "page-read" as const } };
  const draft: Contents = {
    cards: [{ ...card, sources: [{ id: technical.id, role: "definition" }] }],
    sources: [technical],
    reviews: [],
    support: {},
  };
  const unreviewed = new Library(draft);
  const reviews = [
    {
      card: card.id,
      verdict: "approved",
      reviewer: "fixture-peer",
      at: "2026-03-01",
      digest: unreviewed.digest(card.id),
      note: "Synthetic digest fixture.",
    },
  ];
  const reviewed = new Library({ ...draft, reviews });
  assert.equal(eligibleMethods(reviewed, { target: "canvas" }).length, 1);
  assert.deepEqual(eligibleMethods(reviewed, { target: "webgpu-wgsl" }), []);
  assert.deepEqual(
    eligibleMethods(reviewed, {
      target: "webgpu-wgsl",
      browser: { name: "chrome", version: "132" },
    }),
    [],
  );
  const versions = [
    {
      library: "p5",
      from: "1.0.0",
      before: "3.0.0",
      statement: "Return a ready image.",
      source: technical.id,
    },
    {
      library: "p5",
      from: "2.0.0",
      before: null,
      statement: "Return an unresolved value.",
      source: technical.id,
    },
  ];
  const altered = {
    ...draft,
    cards: [{ ...card, sources: [{ id: technical.id, role: "definition" }], versions }],
  };
  const forVersions = new Library(altered);
  const conflict = new Library({
    ...altered,
    reviews: [{ ...reviews[0]!, digest: forVersions.digest(card.id) }],
  });
  assert.deepEqual(eligibleMethods(conflict), []);
  assert.deepEqual(eligibleMethods(conflict, { library: { name: "p5", version: "2.0.0" } }), []);
  assert.equal(eligibleMethods(conflict, { library: { name: "p5", version: "1.5.0" } }).length, 1);
});

test("withdrawing shared browser evidence retracts every dependent method", () => {
  const library = loadLibrary();
  const before = library.query({}).map(({ card }) => card.id);
  const blocked = library.revoke("mdn-bcd");
  assert.ok(blocked.includes("canvas-density"));
  assert.ok(blocked.includes("wgsl-struct-layout"));
  assert.ok(!blocked.includes("koch-turtle"));
  assert.equal(library.query({}).length, before.length - blocked.length);
  assert.equal(
    library.query({}).some(({ card }) => blocked.includes(card.id)),
    false,
  );
});
