import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "../../../packages/contracts/src/index.ts";
import { grant } from "../../../governance/art-inputs/test/support.ts";
import { discover } from "../src/discovery.ts";
import { fixture, setPurpose } from "./fixtures.ts";

test("artist candidates are scoped before ranking and do not conflate duplicate display names", () => {
  const f = fixture(12);
  const a = f.candidates[1]!;
  const b = f.candidates[7]!;
  assert.equal(a.credit, b.credit);
  assert.notEqual(a.artist, b.artist);
  const candidates = f.candidates.map((release) =>
    release.id === b.id ? { ...release, consent: "artist-only" as const } : release,
  );
  const rows = discover(candidates, { ...f.usage, text: "recursion" }, f.authority);
  assert.ok(rows.results.some(({ release }) => release === a.id));
  assert.ok(!rows.results.some(({ release }) => release === b.id));
  const owner = discover(
    candidates,
    { ...f.usage, text: "recursion", actor: b.artist },
    f.authority,
  );
  assert.ok(owner.results.some(({ release }) => release === b.id));
  assert.ok(owner.results.every((result) => result.issuer && result.source && result.credit));
});

test("revoked releases, cached explanations and thumbnails are withheld by current authority", () => {
  const f = fixture(12);
  const target = f.candidates[1]!;
  const query = { ...f.usage, text: "recursion", diversify: true };
  const initial = discover(f.candidates, query, f.authority);
  assert.equal(initial.results[0]?.release, target.id);
  assert.equal(initial.results[0].preview, target.thumbnail?.subject);
  f.revoke(target.thumbnail!.subject);
  const noPreview = discover(f.candidates, query, f.authority);
  assert.equal(noPreview.results[0]?.preview, null);
  f.revoke(target.artwork.subject);
  const fresh = discover(f.candidates, query, f.authority);
  for (const identifier of [target.id, target.source, target.thumbnail!.subject]) {
    assert.equal(JSON.stringify(fresh).includes(identifier), false);
  }
  assert.notEqual(fresh.receipt, initial.receipt);
});

test("release replacement, expired use and missing tags do not fall back to an old release", () => {
  const f = fixture(12);
  const [first, target] = f.candidates;
  assert.ok(first && target);
  const replacement = { ...target, version: 2, id: "new-release", consent: "withdrawn" as const };
  assert.deepEqual(
    discover([target, replacement], { ...f.usage, text: "recursion" }, f.authority).results,
    [],
  );
  const current = f.policy.grants.find(({ subject }) => subject === target.artwork.subject);
  assert.ok(current);
  current.expiresAt = f.usage.at;
  assert.equal(
    discover([target], { ...f.usage, text: "recursion" }, f.authority).outcome,
    "no_eligible_releases",
  );
  assert.equal(
    discover([first], { ...f.usage, text: "unknown-tag" }, f.authority).outcome,
    "no_match",
  );
  assert.equal(
    discover([], { ...f.usage, text: "recursion" }, f.authority).outcome,
    "no_eligible_releases",
  );
  setPurpose(f.policy, "fixture-software", ["display"]);
  assert.equal(
    discover(f.candidates, { ...f.usage, text: "recursion" }, f.authority).outcome,
    "no_eligible_releases",
  );
});

test("unapproved ranking models cannot compare authorized or private metadata", () => {
  const f = fixture(12);
  const asset = f.candidates[0]!.artwork;
  const ranker = {
    qualification: { mode: "verified-local" as const, receipt: asset.digest, model: asset },
    score: () => assert.fail("unapproved model was called"),
  };
  assert.throws(
    () => discover(f.candidates, { ...f.usage, text: "recursion" }, f.authority, ranker),
    /unqualified/,
  );
  assert.throws(
    () =>
      discover(
        f.candidates,
        { ...f.usage, text: "recursion" },
        { ...f.authority, confirmRanker: () => true },
        ranker,
      ),
    /rights_unavailable/,
  );
});

test("display and evaluation scopes alone cannot admit a release to discovery", () => {
  const f = fixture(12);
  const target = f.candidates[1]!;
  setPurpose(f.policy, target.artwork.subject, ["display", "evaluate"]);
  for (const purpose of ["display", "evaluate"] as const) {
    const result = discover([target], { ...f.usage, text: "recursion", purpose }, f.authority);
    assert.equal(result.outcome, "no_eligible_releases");
    assert.deepEqual(result.results, []);
  }
  setPurpose(f.policy, target.artwork.subject, ["index", "display"]);
  assert.equal(
    discover([target], { ...f.usage, text: "recursion", purpose: "display" }, f.authority)
      .results[0]?.release,
    target.id,
  );
});

test("losing a grant lookup during ranking withholds its explanation and preview", () => {
  const f = fixture(12);
  const remove = f.candidates[1]!.artwork.subject;
  let entered = false;
  const authority = {
    ...f.authority,
    grant: (
      asset: Parameters<typeof f.authority.grant>[0],
      purpose: Parameters<typeof f.authority.grant>[1],
    ) => {
      if (asset.subject === remove && purpose === "index") {
        if (entered) return null;
        entered = true;
      }
      return f.authority.grant(asset, purpose);
    },
  };
  assert.throws(
    () => discover(f.candidates, { ...f.usage, text: "recursion" }, authority),
    /artist_discovery_authority_changed/u,
  );
});

test("revocation during a learned callback stops later metadata transfer", () => {
  const f = fixture(8);
  const model = { subject: "synthetic-ranker", digest: sha256("synthetic-no-weights") };
  f.policy.nodes.push({
    id: model.subject,
    digest: model.digest,
    kind: "model-weights",
    material: "synthetic",
  });
  f.policy.grants.push(grant(model.subject, ["evaluate"]));
  f.policy.nodes.push({
    id: "original-fixture-data",
    digest: sha256("art fixture"),
    kind: "dataset",
    material: "synthetic",
  });
  f.policy.grants.push(grant("original-fixture-data", ["evaluate", "training"]));
  f.policy.edges.push({ from: model.subject, to: "original-fixture-data", relation: "trained-on" });
  for (const release of f.candidates)
    setPurpose(f.policy, release.artwork.subject, ["index", "transform"]);
  let calls = 0;
  const modelReceipt = sha256("synthetic-review");
  const ranker = {
    qualification: { mode: "verified-local", receipt: modelReceipt, model },
    score() {
      calls++;
      f.revoke(f.candidates[1]!.artwork.subject);
      return 1;
    },
  };
  assert.throws(
    () =>
      discover(
        f.candidates,
        { ...f.usage, text: "recursion" },
        {
          ...f.authority,
          confirmRanker: (receipt, asset) =>
            receipt === modelReceipt && asset.digest === model.digest,
        },
        ranker,
      ),
    /artist_discovery_authority_changed/,
  );
  assert.equal(calls, 1);
});

test("qualified release citations seal the metadata revision and support Latin aliases", () => {
  const f = fixture(4);
  const release = { ...f.candidates[1]!, techniques: ["géométrie"], title: "Composition" };
  const query = { ...f.usage, text: "geometrie" };
  const first = discover([release], query, f.authority);
  assert.equal(first.outcome, "found");
  assert.ok(first.results[0]?.releaseDigest);
  const edited = discover([{ ...release, credit: "Updated credit" }], query, f.authority);
  assert.notEqual(edited.results[0]?.releaseDigest, first.results[0].releaseDigest);
  assert.notEqual(edited.receipt, first.receipt);
});
