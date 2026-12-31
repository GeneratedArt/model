import assert from "node:assert/strict";
import { test } from "node:test";
import { renderStudy, STUDIES, verifyStudy } from "../src/index.ts";

test("six original studies render, survive a parameter edit and undo byte-for-byte", () => {
  for (const { id, sound } of STUDIES) {
    const rendered = renderStudy(id, 17);
    const changed = renderStudy(id, 17, 2);
    assert.ok(verifyStudy(rendered), id);
    assert.ok(verifyStudy(changed), id);
    assert.equal(rendered.receipt.lock, changed.receipt.lock);
    assert.notEqual(rendered.receipt.digest, changed.receipt.digest);
    assert.notDeepEqual(rendered.receipt.frames, changed.receipt.frames);
    assert.equal(rendered.receipt.pcmDigest !== null, sound);
    assert.deepEqual(renderStudy(id, 17).receipt, rendered.receipt);
  }
  assert.equal(STUDIES.filter(({ sound }) => sound).length, 2);
});

test("capture verifier rejects fake receipt, frozen frame, stale control and slipped PCM", () => {
  const result = renderStudy("ink", 4);
  assert.ok(result.pcm);
  assert.equal(
    verifyStudy({
      ...result,
      receipt: { ...result.receipt, vectorDigest: result.receipt.frames[0]! },
    }),
    false,
  );
  assert.equal(
    verifyStudy({ ...result, frames: result.frames.map(() => result.frames[0]!) }),
    false,
  );
  assert.equal(verifyStudy({ ...result, receipt: { ...result.receipt, seed: 2 } }), false);
  const shifted = Buffer.concat([Buffer.alloc(2), result.pcm.subarray(0, -2)]);
  assert.equal(verifyStudy({ ...result, pcm: shifted }), false);
});

test("the contact sheet has one independently labeled vector for each study", async () => {
  const { contactSheet } = await import("../src/index.ts");
  const svg = contactSheet(17);
  assert.equal((svg.match(/<g transform=/g) ?? []).length, 6);
  for (const { title } of STUDIES) assert.ok(svg.includes(title));
});
