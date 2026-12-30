import assert from "node:assert/strict";
import { test } from "node:test";
import { LocalStudio, type Capability, type Fixture } from "../src/studio.ts";

const profile = {
  alias: "fixture",
  model: "synthetic",
  artifactDigest: "a".repeat(64),
  tokenizerDigest: "b".repeat(64),
  expiresAtMs: 200,
  requiredBytes: 16,
  fixtures: ["source-symbol", "palette"] as const,
};

function setup(configured = true) {
  let cap: Capability = {
    installation: "present",
    authorization: "allowed",
    qualification: "synthetic",
    runtime: "fixture",
    device: "cpu",
    model: profile.model,
    artifactDigest: profile.artifactDigest,
    tokenizerDigest: profile.tokenizerDigest,
    contextTokens: 4096,
    freeBytes: 64,
    launchIdentity: "fixture-launch",
    fixtures: profile.fixtures,
  };
  let now = 100;
  const calls: { identity: string; fixture: Fixture }[] = [];
  const studio = new LocalStudio(configured ? [profile] : [], {
    now: () => now,
    inspect: () => cap,
    run: async (identity, fixture) => {
      calls.push({ identity, fixture });
      return { text: fixture === "source-symbol" ? "fixture.ts:paint" : "#c0ff00", tokens: 4 };
    },
  });
  return {
    studio,
    calls,
    edit: (changes: Partial<Capability>) => {
      cap = { ...cap, ...changes };
    },
    expire: () => {
      now = 200;
    },
  };
}

test("empty profile never invokes a launcher", async () => {
  const { studio, calls } = setup(false);
  assert.deepEqual(studio.doctor("fixture"), { capability: null, blocked: ["profile_missing"] });
  assert.deepEqual(await studio.run("fixture", "palette"), {
    status: "blocked",
    blocked: ["profile_missing"],
  });
  assert.deepEqual(calls, []);
});

test("injected fixture tasks use the same host launch identity", async () => {
  const { studio, calls } = setup();
  assert.deepEqual(await studio.run("fixture", "source-symbol"), {
    status: "complete",
    evidenceClass: "synthetic",
    text: "fixture.ts:paint",
    tokens: 4,
  });
  assert.deepEqual(await studio.run("fixture", "palette"), {
    status: "complete",
    evidenceClass: "synthetic",
    text: "#c0ff00",
    tokens: 4,
  });
  assert.deepEqual(
    calls.map(({ identity }) => identity),
    ["fixture-launch", "fixture-launch"],
  );
});

test("refuses changed weights, constrained capacity, unsupported work, and expired grants", async () => {
  const { studio, calls, edit, expire } = setup();
  edit({ artifactDigest: "changed", freeBytes: 8 });
  assert.deepEqual(await studio.run("fixture", "palette"), {
    status: "blocked",
    blocked: ["identity_mismatch", "memory_insufficient"],
  });
  edit({ artifactDigest: profile.artifactDigest, freeBytes: 64, fixtures: ["source-symbol"] });
  assert.deepEqual(await studio.run("fixture", "palette"), {
    status: "blocked",
    blocked: ["fixture_unsupported"],
  });
  expire();
  assert.deepEqual(await studio.run("fixture", "source-symbol"), {
    status: "blocked",
    blocked: ["grant_expired"],
  });
  assert.deepEqual(calls, []);
});

test("stop suppresses a late result without reporting that the worker stopped", async () => {
  const { studio: source } = setup();
  const cap = source.doctor("fixture").capability;
  assert.ok(cap);
  let complete!: (result: { text: string; tokens: null }) => void;
  const studio = new LocalStudio([profile], {
    now: () => 100,
    inspect: () => cap,
    run: async () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  });
  const result = studio.run("fixture", "palette");
  assert.equal(studio.stop(), "cancellation_requested");
  assert.deepEqual(await studio.run("fixture", "palette"), {
    status: "blocked",
    blocked: ["busy"],
  });
  complete({ text: "late", tokens: null });
  assert.deepEqual(await result, { status: "blocked", blocked: ["cancelled"] });
  assert.equal(studio.stop(), "idle");
});
