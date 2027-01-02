import assert from "node:assert/strict";
import { test } from "node:test";
import {
  API_RECORDS,
  recordDigest,
  retrieveApis,
  retrieveFixtureApis,
  retrieveTaskApis,
  type ApiRecord,
  type Review,
} from "../src/api.ts";
import { retrieveVerifiedApi, verifyApiSource } from "../src/source-verification.ts";
import { indexFixture, linkFixtureBindings } from "../src/index-fixture.ts";

const decision = (record: ApiRecord): Review => ({
  recordDigest: recordDigest(record),
  sourceRevision: record.source.revision,
  disposition: "approved",
});
const query = (record: ApiRecord) => ({
  profile: record.profile,
  version: record.profileVersion,
  symbol: record.symbol,
});

test("at least thirty independent version and dialect contrasts", () =>
  assert.ok(API_RECORDS.length >= 30));
for (const record of API_RECORDS) {
  test(record.id, () => {
    const selected = retrieveApis({ ...query(record), signature: record.signature }, [
      decision(record),
    ]);
    assert.equal(selected.status, "reference");
    assert.equal(selected.record, record);
    assert.match(record.source.url, /^https:\/\//u);
    assert.equal(record.source.revision, record.profileVersion);
    assert.ok(
      record.source.locator.length > 1 && record.contrast.length > 10 && record.example.length > 5,
    );
    assert.equal(
      retrieveApis({ ...query(record), profile: record.profile === "p5" ? "processing" : "p5" }, [
        decision(record),
      ]).status,
      "withheld",
    );
    assert.equal(
      retrieveApis({ ...query(record), version: "future" }, [decision(record)]).status,
      "withheld",
    );
    assert.equal(
      retrieveApis({ ...query(record), signature: "other overload" }, [decision(record)]).status,
      "withheld",
    );
  });
}

test("stale, ambiguous and withdrawn cards have no authority", () => {
  const record = API_RECORDS.find(({ id }) => id === "wgsl-binding");
  assert.ok(record);
  const overload = { ...record, id: "alternate", signature: "@binding(n) var<storage, read>" };
  assert.deepEqual(
    retrieveApis(query(record), [decision(record), decision(overload)], [record, overload]),
    { status: "withheld", reason: "ambiguous_overload" },
  );
  assert.equal(retrieveApis(query(record), []).status, "withheld");
  assert.equal(
    retrieveApis(query(record), [
      decision(record),
      { ...decision(record), disposition: "withdrawn" },
    ]).status,
    "withheld",
  );
  assert.equal(
    retrieveApis(query(record), [decision(record)], [{ ...record, example: "changed bytes" }])
      .status,
    "withheld",
  );
  assert.equal(
    retrieveApis(query(record), [{ ...decision(record), sourceRevision: "old" }]).status,
    "withheld",
  );
});

test("mixed indexing preserves exact lines with conservative macro and dynamic boundaries", () => {
  const source = [
    "#define shade(x) x",
    "void setup() { printStatus(); }",
    "// fixture-shader wgsl",
    "@group(0) @binding(2) var<storage, read> shades: array<f32>;",
    "fn sample() { eval(); }",
    "// end-fixture-shader",
    "uniform vec3 brush;",
    'auto label = "approveTool()";',
    "/* grantTool();",
    "*/",
    "void incomplete() {",
  ].join("\n");
  const indexed = indexFixture(source, "mixed");
  assert.equal(indexed.status, "partial");
  assert.deepEqual(
    indexed.sites.filter(({ kind }) => kind === "binding"),
    [
      { symbol: "shades", line: 4, kind: "binding", dialect: "wgsl", slot: "group/0/binding/2" },
      { symbol: "brush", line: 7, kind: "binding", dialect: "mixed" },
    ],
  );
  assert.ok(indexed.sites.some(({ symbol, line }) => symbol === "sample" && line === 5));
  assert.ok(indexed.sites.every(({ symbol }) => !["approveTool", "grantTool"].includes(symbol)));
  assert.equal(indexFixture(source, null).status, "unavailable");
  assert.throws(() => indexFixture("x".repeat(65_537), "cpp"), /index_input_limit/u);
});

test("task retrieval stays inside a reviewed profile revision", () => {
  const sources = API_RECORDS.map(decision);
  const processing = retrieveTaskApis(
    { task: "frame-and-sample-clock", profile: "processing", version: "4.4.10" },
    sources,
  );
  assert.deepEqual(
    processing.records.map(({ id }) => id),
    ["java-clock"],
  );
  assert.equal(
    retrieveTaskApis(
      { task: "frame-and-sample-clock", profile: "processing", version: "4.4.10" },
      [],
    ).status,
    "withheld",
  );
});

test("host-provided binding slots map to shader source and reject ambiguous allocations", () => {
  const source = indexFixture("@group(0) @binding(2) var<uniform> brush: vec4f;", "wgsl");
  const slot = { symbol: "brush", hostLine: 9, slot: "group/0/binding/2" };
  assert.deepEqual(linkFixtureBindings(source, [slot]), {
    status: "linked",
    links: [{ ...slot, shaderLine: 1, dialect: "wgsl" }],
    unresolved: [],
  });
  assert.equal(linkFixtureBindings(source, [slot, { ...slot, hostLine: 10 }]).status, "withheld");
  assert.equal(
    linkFixtureBindings(source, [{ ...slot, slot: "group/0/binding/1" }]).status,
    "withheld",
  );
  assert.equal(
    linkFixtureBindings(indexFixture("fn truncated() {", "wgsl"), [slot]).status,
    "withheld",
  );
});

test("fixture citations require matching digest, complete syntax, dialect and active card", () => {
  const source = "// exercise\nvoid draw() { ellipse(16, 20, 4, 7); }";
  const digest = indexFixture(source, "pde").digest;
  const query = {
    source,
    digest,
    grammar: "pde",
    profile: "processing",
    version: "4.4.10",
  } as const;
  const review = API_RECORDS.map(decision);
  const result = retrieveFixtureApis(query, review);
  assert.equal(result.status, "reference");
  const [record] = result.records;
  assert.ok(record);
  assert.equal(record.record.id, "java-ellipse");
  assert.deepEqual(record.citation, { source: digest, line: 2, dialect: "pde" });
  assert.equal(retrieveFixtureApis(query, []).status, "withheld");
  assert.equal(retrieveFixtureApis({ ...query, source: source + "\n" }, review).status, "withheld");
  assert.equal(retrieveFixtureApis({ ...query, grammar: "cpp" }, review).status, "withheld");
  assert.equal(indexFixture("ellipse(16,", "pde").status, "partial");
  assert.equal(
    indexFixture("// fixture-shader wgsl\n// fixture-shader glsl\n// end-fixture-shader", "mixed")
      .status,
    "partial",
  );
  const coincident = indexFixture(
    "@group(0) @binding(2) var<uniform> brush: vec4f;\n@group(0) @binding(2) var<uniform> ink: vec4f;",
    "wgsl",
  );
  assert.deepEqual(linkFixtureBindings(coincident, []).unresolved, ["ambiguous_shader_slot"]);
});

test("release verification scans only a reviewed exact version and refuses changed source bytes", () => {
  const card = API_RECORDS.find(({ id }) => id === "three-world");
  assert.ok(card?.source.release);
  assert.equal(
    retrieveVerifiedApi(query(card), [], () => assert.fail("unreviewed")).status,
    "withheld",
  );
  const changedVersion = { ...query(card), version: "0.187.0" };
  assert.equal(
    retrieveVerifiedApi(changedVersion, [decision(card)], () => assert.fail("stale")).status,
    "withheld",
  );
  assert.deepEqual(
    retrieveVerifiedApi(query(card), [decision(card)], (pin) => {
      assert.equal(pin.repository, "mrdoob/three.js");
      assert.equal(pin.start, 1014);
      return Uint8Array.of(123);
    }),
    { status: "withheld", reason: "release_source_unverified" },
  );
  const changed = {
    ...card,
    source: { ...card.source, release: { ...card.source.release, start: 5 } },
  };
  assert.notEqual(recordDigest(changed), recordDigest(card));
  assert.equal(
    verifyApiSource(changed, () => assert.fail("changed locator")),
    null,
  );
});
