import assert from "node:assert/strict";
import { test } from "node:test";
import { DIMENSIONAL_CASES } from "../src/index.ts";
import { evaluateDevelopment } from "../../specialist-tasks/src/index.ts";
import { context, fixtureAnswer } from "../../specialist-tasks/test/support.ts";
import { STUDIES, renderStudy } from "../../../labs/dimensional-studies/src/index.ts";
import { sha256 } from "../../../packages/contracts/src/index.ts";

test("six dimensional rubrics detect a wrong model in each modality", () => {
  const cases = DIMENSIONAL_CASES;
  assert.equal(cases.length, 48);
  const expected = new Map(cases.map((item) => [item.id, [fixtureAnswer(item)]]));
  const green = evaluateDevelopment(cases, expected, context);
  assert.equal(green.accepted, 48);
  assert.equal(green.grouped.length, 6);
  const fault: Record<string, Record<string, unknown>> = {
    dimension: { domain: 3 },
    fields: { "terminal-length": 2 },
    interference: { method: "classical-walk" },
    "phase-colour": { end: 42 },
    "av-clock": { "sample-index": -1 },
    "artistic-edit": { palette: "pink" },
  };
  const faulty = new Map(
    cases.map((item) => {
      const control = fixtureAnswer(item);
      return [item.id, [{ ...control, values: { ...control.values, ...fault[item.family] } }]];
    }),
  );
  assert.equal(evaluateDevelopment(cases, faulty, context).accepted, 0);
});

test("six CPU studies preserve their locks, reverse a motion edit and align any PCM from the bytes", () => {
  let audioStudies = 0;
  for (const study of STUDIES) {
    const seed = 93;
    const original = renderStudy(study.id, seed);
    const edited = renderStudy(study.id, seed, 2);
    const undone = renderStudy(study.id, seed, 1);
    assert.equal(edited.receipt.lock, original.receipt.lock);
    assert.equal(original.receipt.seed, edited.receipt.seed);
    assert.equal(original.svg, edited.svg, "a motion change preserves the first-frame vector");
    const frames = original.frames.map((frame) => sha256(frame));
    assert.equal(frames.length, 24);
    assert.ok(new Set(frames).size > 1, `${study.id} is frozen`);
    assert.deepEqual(frames, original.receipt.frames);
    assert.notDeepEqual(
      edited.frames.map((frame) => sha256(frame)),
      frames,
    );
    assert.equal(original.receipt.digest, undone.receipt.digest);
    assert.match(original.svg, /<svg [^>]+viewBox="0 0 64 64"/);
    if (original.pcm !== null) {
      audioStudies++;
      const sampleCount = original.pcm.length / 2;
      assert.equal(sampleCount, frames.length * 2_000);
      const starts = [];
      let silence = 128;
      for (let index = 0; index < sampleCount; index++) {
        const value = original.pcm.readInt16LE(index * 2);
        if (value === 0) silence++;
        else {
          if (silence >= 128) starts.push(index);
          silence = 0;
        }
      }
      assert.deepEqual(
        starts,
        frames.map((_, frame) => frame * 2_000),
      );
      assert.equal(sha256(original.pcm), original.receipt.pcmDigest);
      assert.equal(sha256(undone.pcm ?? new Uint8Array()), original.receipt.pcmDigest);
    }
  }
  assert.equal(audioStudies, 2);
});
