import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assessCapture,
  isComplete,
  jobId,
  objectMetadata,
  outputKey,
  processDelivery,
  type RenderEvidence,
} from "../src/index.ts";
import { drain, EDITION, mintJob, png, previewJob, rendered, TOKEN, world } from "./fakes.ts";

const once = (message: unknown, w: ReturnType<typeof world>, attempt = 1) =>
  processDelivery({ message, attempt }, w.deps);

test("a complete path is verified, stored once and indexed", async () => {
  const w = world();
  const r = await once(mintJob, w);
  assert.deepEqual([r.delivery, r.capture, r.reasons], ["acknowledged", "verified", []]);
  assert.ok(isComplete(r));
  assert.equal(r.objectKey, outputKey(mintJob));
  assert.equal(w.index.rows.get(EDITION), outputKey(mintJob));
  assert.equal(w.store.objects.size, 1);
});

test("an acknowledged message with an unverified image is not complete", async () => {
  const done = await once(previewJob, world());
  assert.equal(done.delivery, "acknowledged");
  for (const capture of ["unverified", "timed-out", "failed", "missing", "cancelled"] as const)
    assert.equal(isComplete({ ...done, capture }), false);
});

test("the output address and identity follow from the inputs", () => {
  const other = { ...previewJob, tokenHash: `0x${"cd".repeat(32)}` };
  assert.notEqual(jobId(previewJob), jobId(other));
  assert.notEqual(outputKey(previewJob), outputKey(other));
  assert.equal(outputKey({ ...previewJob }), outputKey(previewJob));
});

test("a bad message goes to review at once and never reaches the renderer", async () => {
  const w = world();
  for (const over of [{ bundleCid: null }, { bundleCid: "null" }, { tokenHash: "0xpreview" }]) {
    const r = await once({ ...previewJob, ...over }, w);
    assert.deepEqual([r.delivery, r.capture], ["dead-letter", "failed"]);
    assert.equal(r.problems.length, 1);
  }
  assert.equal(w.counts.renders, 0);
});

test("duplicate and repeated deliveries leave one verified output", async () => {
  const w = world();
  const { reports, dead } = await drain([mintJob, mintJob, { ...mintJob }], w.deps);
  assert.deepEqual(
    reports.map((r) => [r.capture, r.duplicate]),
    [
      ["verified", false],
      ["verified", true],
      ["verified", true],
    ],
  );
  assert.deepEqual([w.counts.renders, w.store.objects.size, dead.length], [1, 1, 0]);
});

test("a delivery that overlaps a running one is not reported as done", async () => {
  let finish: (e: RenderEvidence) => void = () => undefined;
  const w = world(() => new Promise((resolve) => (finish = resolve)));
  const first = once(previewJob, w);
  const second = await once(previewJob, w);
  assert.deepEqual(
    [second.delivery, second.capture, second.reasons],
    ["retry", "missing", ["IN_PROGRESS"]],
  );
  finish(rendered());
  assert.equal((await first).capture, "verified");
  assert.equal(w.counts.renders, 1);
});

test("a duplicate is checked again: a lost object or pointer is not complete", async () => {
  const lost = world();
  await once(previewJob, lost);
  lost.store.objects.clear();
  lost.store.fault = "lose";
  const r = await once(previewJob, lost, 3);
  assert.deepEqual([r.delivery, r.reasons], ["dead-letter", ["OBJECT_MISSING"]]);

  const moved = world();
  await once(mintJob, moved);
  moved.index.rows.delete(EDITION);
  const m = await once(mintJob, moved, 3);
  assert.deepEqual([m.delivery, m.reasons], ["dead-letter", ["INDEX_MISSING"]]);
  assert.equal(isComplete(m), false);
});

test("a screenshot taken after the fallback timer is a timeout, not a preview", async () => {
  const w = world(() => rendered({ readiness: "fallback" }));
  const { reports, dead } = await drain([previewJob], w.deps);
  assert.deepEqual(
    reports.map((r) => [r.delivery, r.capture]),
    [
      ["retry", "timed-out"],
      ["retry", "timed-out"],
      ["dead-letter", "timed-out"],
    ],
  );
  assert.equal(dead.length, 1);
  assert.equal(w.store.puts, 0);
});

test("a renderer that never answers is ended by the deadline and told to stop", async () => {
  const w = world();
  const seen: AbortSignal[] = [];
  w.deps.renderer = {
    render: (_job, signal) => {
      seen.push(signal);
      return new Promise(() => undefined);
    },
  };
  w.deps.deadline = () => Promise.resolve();
  const r = await once(previewJob, w);
  assert.deepEqual([r.delivery, r.capture], ["retry", "timed-out"]);
  assert.equal(seen[0]?.aborted, true);
});

test("cancelling stops the work, before or during the render", async () => {
  const w = world(() => new Promise(() => undefined));
  const cancel = new AbortController();
  const running = processDelivery(
    { message: previewJob, attempt: 1, cancel: cancel.signal },
    w.deps,
  );
  await new Promise((resolve) => setImmediate(resolve));
  cancel.abort();
  const r = await running;
  assert.deepEqual([r.delivery, r.capture], ["dead-letter", "cancelled"]);
  const early = await processDelivery(
    { message: previewJob, attempt: 1, cancel: AbortSignal.abort() },
    w.deps,
  );
  assert.deepEqual([early.capture, w.counts.renders, w.store.puts], ["cancelled", 1, 0]);
});

test("a failed browser, page or renderer never stores anything", async () => {
  const cases: [Partial<RenderEvidence>, string, string][] = [
    [{ outcome: "browser-ended" }, "failed", "BROWSER_ENDED"],
    [{ outcome: "unavailable" }, "failed", "RENDERER_UNAVAILABLE"],
    [{ outcome: "embedding-blocked" }, "failed", "EMBEDDING_BLOCKED"],
    [{ pageStatus: 400 }, "failed", "PAGE_ERROR"],
    [{ pageStatus: null }, "failed", "PAGE_ERROR"],
    [{ tokenHash: "0x00" }, "unverified", "TOKEN_HASH_MISMATCH"],
    [{ tokenHash: null }, "unverified", "TOKEN_HASH_MISMATCH"],
    [{ bundleDigest: null }, "unverified", "BUNDLE_MISMATCH"],
    [{ image: null }, "unverified", "IMAGE_MISSING"],
    [{ image: png(256, 512) }, "unverified", "IMAGE_DIMENSIONS"],
    [{ image: Buffer.from("not a png") }, "unverified", "IMAGE_DIMENSIONS"],
    [{ image: png().subarray(0, 33) }, "unverified", "IMAGE_DIMENSIONS"],
    [{ image: png().subarray(0, -1) }, "unverified", "IMAGE_DIMENSIONS"],
    [{ image: Buffer.concat([png(), Buffer.alloc(1)]) }, "unverified", "IMAGE_DIMENSIONS"],
    [
      { image: Buffer.concat([png().subarray(0, 33), png().subarray(-12)]) },
      "unverified",
      "IMAGE_DIMENSIONS",
    ],
  ];
  for (const [over, status, reason] of cases) {
    const w = world(() => rendered(over));
    const r = await once(previewJob, w);
    assert.deepEqual([r.capture, r.reasons, w.store.puts], [status, [reason], 0], reason);
    assert.equal(r.objectKey, null);
  }
  const w = world(() => Promise.reject(new Error("synthetic")));
  assert.deepEqual((await once(previewJob, w)).reasons, ["RENDERER_UNAVAILABLE"]);
});

test("a stored object must match on bytes and metadata when read back", async () => {
  for (const [fault, reason] of [
    ["corrupt", "OBJECT_MISMATCH"],
    ["drop-metadata", "OBJECT_METADATA"],
    ["lose", "OBJECT_MISSING"],
  ] as const) {
    const w = world();
    w.store.fault = fault;
    const { reports, dead } = await drain([mintJob], w.deps);
    assert.deepEqual(reports.at(-1)?.reasons, [reason]);
    assert.deepEqual([dead.length, reports.length], [1, 3]);
    assert.equal(w.index.rows.get(EDITION), null, "no pointer to a bad object");
  }
});

test("an existing different object is never replaced", async () => {
  const w = world();
  const image = png(512, 512, 9);
  w.store.objects.set(outputKey(previewJob), {
    bytes: image,
    metadata: objectMetadata(previewJob, image),
  });
  const r = await once(previewJob, w);
  assert.deepEqual([r.capture, r.reasons], ["unverified", ["OBJECT_MISMATCH", "OBJECT_METADATA"]]);
  assert.equal(w.store.objects.get(outputKey(previewJob))?.bytes, image);
});

test("a retry after a storage error continues without a second render", async () => {
  for (const fault of ["throw-before", "throw-after"] as const) {
    const w = world();
    w.store.fault = fault;
    const first = await once(previewJob, w);
    assert.deepEqual(
      [first.delivery, first.capture, first.reasons],
      ["retry", "unverified", ["DEPENDENCY_ERROR"]],
    );
    w.store.fault = "none";
    const second = await once(previewJob, w, 2);
    assert.deepEqual([second.capture, w.counts.renders], ["verified", 1]);
  }
});

test("a partial index write is not complete until the pointer is read back", async () => {
  for (const fault of ["throw-before", "throw-after"] as const) {
    const w = world();
    w.index.fault = fault;
    const first = await once(mintJob, w);
    assert.deepEqual([first.delivery, first.capture], ["retry", "unverified"]);
    w.index.fault = "none";
    assert.equal((await once(mintJob, w, 2)).capture, "verified");
    assert.equal(w.counts.renders, 1);
  }
});

test("an update that changes no row ends as a dead letter, never as complete", async () => {
  const w = world();
  w.index.rows.delete(EDITION);
  const { reports, dead } = await drain([mintJob], w.deps);
  assert.equal(dead.length, 1);
  assert.ok(reports.every((r) => !isComplete(r) && r.reasons.includes("INDEX_MISSING")));
});

test("only assessCapture grants verified, and it needs every piece of evidence", () => {
  const image = png();
  const full = {
    job: mintJob,
    render: rendered({ image }),
    stored: { bytes: image, metadata: objectMetadata(mintJob, image) },
    indexed: outputKey(mintJob) as string | null,
  };
  assert.equal(assessCapture(full).status, "verified");
  const without = [
    { ...full, job: null },
    { ...full, render: null },
    { ...full, stored: null },
    { ...full, indexed: null },
    { ...full, indexed: "captures/old.png" },
    { ...full, stored: { bytes: image, metadata: objectMetadata(previewJob, image) } },
  ];
  for (const evidence of without) assert.notEqual(assessCapture(evidence).status, "verified");
  // An acknowledgement is not an input, and adding one changes nothing.
  const acknowledged = { ...full, stored: null, delivery: "acknowledged" };
  assert.deepEqual(assessCapture(acknowledged).reasons, ["OBJECT_MISSING"]);
  assert.equal(TOKEN.length, 66);
});
