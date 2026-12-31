import assert from "node:assert/strict";
import { test } from "node:test";
import { GatewayError, readReviewedSpeech, type ReviewedSpeechGrantV1 } from "../src/index.ts";

const scope = {
  project: "fixture",
  principalId: "artist",
  purpose: "concept",
  classification: "private",
} as const;
const allow: ReviewedSpeechGrantV1 = {
  ...scope,
  handle: "opaque",
  revision: "review-a",
  version: 1,
  capability: "local_reviewed_transcript",
  expiresAtMs: 100,
};
const expected = "Keep the centre fixed, slow the outer layers and use no red.";
const denied = (error: unknown) => error instanceof GatewayError && error.code === "policy_denied";

test("a local consent broker releases exact artist-reviewed text only for the matching scope", async () => {
  let reads = 0;
  let time = 0;
  const signal = new AbortController().signal;
  const broker = {
    inspect: () => allow,
    read: async () => {
      reads++;
      return expected;
    },
  };
  await assert.rejects(readReviewedSpeech(undefined, "opaque", scope, signal), denied);
  await assert.rejects(
    readReviewedSpeech(broker, "opaque", { ...scope, purpose: "research" }, signal, () => time),
    denied,
  );
  time = 100;
  await assert.rejects(
    readReviewedSpeech(broker, "opaque", scope, signal, () => time),
    denied,
  );
  assert.equal(reads, 0);
  time = 1;
  assert.deepEqual(await readReviewedSpeech(broker, "opaque", scope, signal, () => time), {
    role: "user",
    content: expected,
  });
  assert.equal(reads, 1);
});

test("drops a result that arrives after revocation or cancellation", async () => {
  let grant: ReviewedSpeechGrantV1 | null = allow;
  const reviewed = Promise.withResolvers<string>();
  const broker = { inspect: () => grant, read: () => reviewed.promise };
  const controller = new AbortController();
  const attempt = readReviewedSpeech(broker, "opaque", scope, controller.signal, () => 1);
  grant = null;
  reviewed.resolve(expected);
  await assert.rejects(attempt, denied);

  grant = allow;
  const late = Promise.withResolvers<string>();
  const aborted = readReviewedSpeech(
    { ...broker, read: () => late.promise },
    "opaque",
    scope,
    controller.signal,
    () => 1,
  );
  controller.abort();
  await assert.rejects(aborted, { code: "cancelled" });
  late.resolve(expected);
});
