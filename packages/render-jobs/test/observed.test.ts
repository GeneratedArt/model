import assert from "node:assert/strict";
import { test } from "node:test";
import {
  diagnose,
  observedAssetUrl,
  observedCaptureUrl,
  observedDelivery,
  observedMintPageUrl,
  observedPreviewMessage,
  observedRendererStatus,
  type ObservedWorld,
} from "../src/index.ts";
import { CID, previewJob, TOKEN } from "./fakes.ts";

const BASE = "https://renderer.invalid";
const message = observedPreviewMessage({
  projectId: "p1",
  slug: "synthetic-one",
  repo: "synthetic/one",
  tag: null,
  tokenHash: TOKEN,
  userId: "u1",
});
const good: ObservedWorld = {
  pageStatus: 200,
  navigates: true,
  signals: true,
  storage: "ok",
  index: 1,
};
const mint = { type: "mint", cid: CID, hash: TOKEN };

test("mismatch 1: the preview producer sends no CID, so the capture can never start", () => {
  assert.equal("cid" in message, false);
  assert.throws(() => observedCaptureUrl(BASE, message), /no cid/);
  assert.deepEqual(diagnose(message), [
    "SCHEMA_UNVERSIONED",
    "CID_MISSING",
    "BUNDLE_DIGEST_MISSING",
    "DIMENSIONS_MISSING",
  ]);
  // Every attempt fails the same way, although the API answered `queued: true`.
  for (let attempt = 0; attempt < 4; attempt++)
    assert.equal(observedDelivery(message, good).settled, "retry");
});

test("mismatch 2: the mint page asks for a hash that the renderer refuses", () => {
  const answer = observedRendererStatus(observedMintPageUrl(BASE, CID));
  assert.deepEqual(answer, { status: 400, body: "invalid hash" });
  const missing = observedRendererStatus(observedMintPageUrl(BASE, null));
  assert.deepEqual(missing, { status: 400, body: "invalid cid" });
});

test("the capture address is accepted when a CID is present", () => {
  assert.equal(observedRendererStatus(observedCaptureUrl(BASE, mint)).status, 200);
});

test("bundle files are requested from the renderer, which serves none of them", () => {
  const url = observedAssetUrl(BASE, CID, "./vendor/p5.min.js");
  assert.equal(url, `${BASE}/vendor/p5.min.js`);
  assert.equal(observedRendererStatus(url).status, 404);
});

test("the capture worker acknowledges five results that nobody verified", () => {
  const cases: [Partial<ObservedWorld>, string[]][] = [
    [{ pageStatus: 400 }, ["PAGE_STATUS"]],
    [{ pageStatus: 502 }, ["PAGE_STATUS"]],
    [{ signals: false }, ["READINESS_FALLBACK"]],
    [{ index: 0 }, ["INDEX_ROWS"]],
    [
      { pageStatus: 502, signals: false, index: 0 },
      ["PAGE_STATUS", "READINESS_FALLBACK", "INDEX_ROWS"],
    ],
  ];
  for (const [world, unrecorded] of cases)
    assert.deepEqual(observedDelivery(mint, { ...good, ...world }), {
      settled: "ack",
      stored: true,
      unrecorded,
    });
});

test("an index error after storage leaves an object that nothing points to", () => {
  const r = observedDelivery(mint, { ...good, index: "throws" });
  assert.deepEqual([r.settled, r.stored], ["retry", true]);
  assert.equal(observedDelivery(mint, { ...good, storage: "throws" }).stored, false);
  assert.equal(observedDelivery(mint, { ...good, navigates: false }).settled, "retry");
});

test("diagnose names each problem and accepts only the versioned job", () => {
  assert.deepEqual(diagnose(previewJob), []);
  const only = (over: object) => diagnose({ ...previewJob, ...over });
  assert.deepEqual(only({ bundleCid: null }), ["CID_MISSING"]);
  assert.deepEqual(only({ bundleCid: "null" }), ["CID_INVALID"]);
  assert.deepEqual(only({ bundleCid: "abcdefghij" }), ["CID_INVALID"]);
  assert.deepEqual(only({ tokenHash: "0xpreview" }), ["TOKEN_HASH_INVALID"]);
  // The indexer stores "0x" when it cannot read the hash.
  assert.deepEqual(only({ tokenHash: "0x" }), ["TOKEN_HASH_INVALID"]);
  assert.deepEqual(only({ tokenHash: null }), ["TOKEN_HASH_MISSING"]);
  assert.deepEqual(only({ width: undefined }), ["DIMENSIONS_MISSING"]);
  assert.deepEqual(only({ extra: 1 }), ["SHAPE"]);
  assert.deepEqual(only({ kind: "mint" }), ["EDITION_MISMATCH"]);
  assert.deepEqual(diagnose(null), ["NOT_AN_OBJECT"]);
});
