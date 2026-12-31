import assert from "node:assert/strict";
import { test } from "node:test";
import { crc32 } from "node:zlib";
import {
  assessCapture,
  isComplete,
  jobId,
  objectMetadata,
  outputKey,
  pngSize,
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
    [{ image: png(512, 512, 0, 9) }, "unverified", "IMAGE_DIMENSIONS"],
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

test("a cancellation is seen at every step before the last write", async () => {
  const run = async (
    job: typeof mintJob,
    arm: (w: ReturnType<typeof world>, stop: () => void) => void,
  ) => {
    const w = world();
    const cancel = new AbortController();
    arm(w, () => {
      cancel.abort();
    });
    const r = await processDelivery({ message: job, attempt: 1, cancel: cancel.signal }, w.deps);
    return { w, r };
  };
  const inRender = await run(mintJob, (w, stop) => {
    w.deps.renderer = {
      render: () => {
        stop();
        return Promise.resolve(rendered());
      },
    };
  });
  assert.deepEqual([inRender.r.capture, inRender.w.store.puts], ["cancelled", 0]);
  // A renderer that fails because it was cancelled must not lead to a retry.
  const failing = await run(mintJob, (w, stop) => {
    w.deps.renderer = {
      render: () => {
        stop();
        return Promise.resolve(rendered({ outcome: "browser-ended" }));
      },
    };
  });
  assert.deepEqual([failing.r.delivery, failing.r.capture], ["dead-letter", "cancelled"]);
  for (const job of [mintJob, previewJob]) {
    const inPut = await run(job, (w, stop) => {
      const put = w.store.putIfAbsent.bind(w.store);
      w.store.putIfAbsent = (key, object) => {
        stop();
        return put(key, object);
      };
    });
    assert.deepEqual([inPut.r.capture, inPut.r.objectKey], ["cancelled", null]);
    assert.equal(inPut.w.index.rows.get(EDITION), null);
  }
});

test("a cancelled job whose store or index then fails is not tried again", async () => {
  for (const [step, capture] of [
    ["putIfAbsent", "cancelled"],
    ["get", "cancelled"],
    ["setImage", "unverified"],
  ] as const) {
    const w = world();
    const cancel = new AbortController();
    const fail = () => {
      cancel.abort();
      return Promise.reject(new Error("synthetic"));
    };
    if (step === "setImage") w.index.setImage = fail;
    else w.store[step] = fail;
    const r = await processDelivery(
      { message: mintJob, attempt: 1, cancel: cancel.signal },
      w.deps,
    );
    assert.deepEqual([r.delivery, r.capture], ["dead-letter", capture], step);
    assert.ok(r.reasons.includes("CANCELLED"));
  }
});

test("cancelling a repeat does not hide what an earlier delivery may have written", async () => {
  const w = world();
  assert.equal(
    (await processDelivery({ message: mintJob, attempt: 1 }, w.deps)).capture,
    "verified",
  );
  w.store.get = () => Promise.reject(new Error("synthetic"));
  const r = await processDelivery(
    { message: mintJob, attempt: 2, cancel: AbortSignal.abort() },
    w.deps,
  );
  assert.deepEqual([r.delivery, r.capture], ["dead-letter", "unverified"]);
});

test("a late repeat of an old job does not move the edition pointer back", async () => {
  const w = world((job) => rendered({ bundleDigest: job.bundleDigest }));
  assert.equal((await once(mintJob, w)).capture, "verified");
  const edition = { ...mintJob.edition, replaces: outputKey(mintJob) } as typeof mintJob.edition;
  const newer = { ...mintJob, bundleDigest: `sha256:${"7".repeat(64)}`, edition };
  assert.equal((await once(newer, w)).capture, "verified");
  const late = await once(mintJob, w);
  assert.deepEqual([late.capture, late.reasons], ["unverified", ["INDEX_MISMATCH"]]);
  assert.equal(w.index.rows.get(EDITION), outputKey(newer));
  assert.ok(isComplete(await once(newer, w)), "the current one can still be repeated");
});

test("a bad attempt number or a changed message cannot confuse the report", async () => {
  for (const attempt of [NaN, 0, -1, 1.5, undefined, "1"]) {
    const w = world();
    const r = await processDelivery({ message: previewJob, attempt: attempt as number }, w.deps);
    assert.deepEqual([r.delivery, r.reasons, r.attempt], ["dead-letter", ["INVALID_ATTEMPT"], 0]);
    assert.deepEqual([w.counts.renders, w.store.puts], [0, 0]);
  }
  const message = { ...previewJob };
  const w = world((job) => {
    job.tokenHash = message.tokenHash = `0x${"ef".repeat(32)}`;
    return rendered();
  });
  const r = await once(message, w);
  assert.deepEqual([r.jobId, r.capture], [jobId(previewJob), "verified"]);
  assert.equal(w.store.objects.get(outputKey(previewJob))?.metadata["job-id"], jobId(previewJob));
  assert.equal((await once({ ...previewJob, f: () => 1 }, w)).capture, "failed");
});

test("evidence of the wrong type is never verified and never throws", () => {
  const image = png();
  const stored = { bytes: image, metadata: objectMetadata(previewJob, image) };
  const assess = (render: object, store: unknown = stored) =>
    assessCapture({
      job: previewJob,
      render: { ...rendered(), ...render },
      stored: store as typeof stored,
      indexed: null,
    }).status;
  assert.equal(assess({}), "verified");
  for (const outcome of ["constructor", "__proto__", undefined, null, 1])
    assert.equal(assess({ outcome }), "failed");
  for (const odd of ["text", {}, [], 5, undefined]) {
    assert.equal(assess({ image: odd }), "unverified");
    assert.equal(assess({}, { ...stored, bytes: odd }), "unverified");
    assert.equal(assess({}, { ...stored, metadata: odd }), "unverified");
  }
});

test("a store that never answers ends at the deadline", async () => {
  const w = world();
  w.store.get = () => new Promise(() => undefined);
  let steps = 0;
  // The render is the first step. Every later one runs out of time.
  w.deps.deadline = () => (steps++ === 0 ? new Promise(() => undefined) : Promise.resolve());
  w.store.putIfAbsent = () => new Promise(() => undefined);
  const r = await once(previewJob, w);
  assert.deepEqual(
    [r.delivery, r.capture, r.reasons],
    ["retry", "unverified", ["DEPENDENCY_ERROR"]],
  );
});

test("capture rejects PNG data that decodes but exceeds its valid chunk stream", () => {
  const clean = Buffer.from(png());
  function chunk(name: string, data: Buffer): Buffer {
    const encoded = Buffer.alloc(data.length + 12);
    encoded.writeUInt32BE(data.length);
    encoded.write(name, 4, "ascii");
    data.copy(encoded, 8);
    encoded.writeUInt32BE(crc32(encoded.subarray(4, -4)), encoded.length - 4);
    return encoded;
  }
  assert.ok(pngSize(clean));
  const before = clean.subarray(0, 33);
  const bytes = clean.readUInt32BE(33);
  const data = clean.subarray(41, 41 + bytes);
  const end = clean.subarray(45 + bytes);
  for (const altered of [
    Buffer.concat([before, chunk("IDAT", Buffer.concat([data, Buffer.of(0)])), end]),
    Buffer.concat([before, chunk("IDAT", data), chunk("IEND", Buffer.of(0))]),
    Buffer.concat([before, chunk("ABCD", Buffer.alloc(0)), clean.subarray(33)]),
    Buffer.concat([
      before,
      chunk("IDAT", data.subarray(0, 1)),
      chunk("tEXt", Buffer.of(0)),
      chunk("IDAT", data.subarray(1)),
      end,
    ]),
  ])
    assert.equal(pngSize(altered), null);
});
