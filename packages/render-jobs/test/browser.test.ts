import assert from "node:assert/strict";
import { test } from "node:test";
import { probeSandbox, runFixture, type FixtureName } from "@generatedart/artwork-sandbox";
import { isComplete, pngSize, processDelivery, type RenderEvidence } from "../src/index.ts";
import { previewJob, TOKEN, world } from "./fakes.ts";

const capability = await probeSandbox();
const skip =
  capability.fixtures === "AVAILABLE" || process.env["GART_REQUIRE_RUNNER"] === "1"
    ? false
    : `BLOCKED: ${capability.blockedBy}`;

test(
  "embedding is blocked by the product's headers, while direct capture works",
  { skip },
  async () => {
    const limits = { wallMs: 4000 };
    const run = async (mode: "embed" | "direct", headers: "product" | "strict") =>
      (await runFixture("still", capability, { mode, headers, limits })).receipt.outcome;
    assert.equal(await run("embed", "product"), "TIMEOUT");
    assert.equal(await run("direct", "product"), "RENDERED");
    assert.equal(await run("embed", "strict"), "RENDERED");
  },
);

test(
  "a capture page hears the renderer's signal but not the template SDK's",
  { skip },
  async () => {
    const heard = async (name: FixtureName) =>
      (await runFixture(name, capability, { mode: "direct" })).run?.report;
    assert.equal(await heard("signalMessage"), '{"heard":true}');
    assert.equal(await heard("signalEvent"), '{"heard":false}');
  },
);

test("a synthetic job is verified through a real browser", { skip }, async () => {
  const wanted = await runFixture("token", capability, { mode: "direct", tokenHash: TOKEN });
  const size = pngSize(wanted.run?.screenshot ?? Buffer.alloc(0));
  assert.ok(size && wanted.receipt.bundleDigest);
  const job = { ...previewJob, ...size, bundleDigest: wanted.receipt.bundleDigest };
  const render = (tokenHash: string) => async (): Promise<RenderEvidence> => {
    const { receipt, run } = await runFixture("token", capability, { mode: "direct", tokenHash });
    const page = JSON.parse(run?.report ?? "{}") as { ready?: boolean; hash?: string };
    return {
      outcome: receipt.outcome === "RENDERED" ? "rendered" : "browser-ended",
      pageStatus: 200,
      readiness: page.ready ? "signal" : "fallback",
      tokenHash: page.hash ?? null,
      bundleDigest: receipt.bundleDigest,
      image: run?.screenshot ?? null,
    };
  };
  const good = world(render(TOKEN));
  const r = await processDelivery({ message: job, attempt: 1 }, good.deps);
  assert.ok(isComplete(r), r.reasons.join());
  assert.equal(r.imageDigest, wanted.receipt.screenshotDigest);

  // The same picture for the wrong token must not pass.
  const wrong = world(render(`0x${"cd".repeat(32)}`));
  const w = await processDelivery({ message: job, attempt: 1 }, wrong.deps);
  assert.deepEqual(w.reasons, ["TOKEN_HASH_MISMATCH"]);
});

test("a token hash cannot carry anything else into the page address", { skip }, async () => {
  const { receipt } = await runFixture("token", capability, { tokenHash: '0x"><script>' });
  assert.deepEqual([receipt.outcome, receipt.reason], ["DENIED", "TOKEN_HASH"]);
});
