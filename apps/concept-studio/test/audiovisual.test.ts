import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sha256 } from "../../../packages/contracts/src/index.ts";
import { buildWorkflow } from "../../../packages/art-output-plans/src/workflow.ts";
import { isInsideWorkTree } from "../../../packages/evidence-store/src/data-dir.ts";
import { renderAudiovisual } from "../src/audiovisual.ts";
import { saveStudioBundle } from "../src/export.ts";
import { draft, FOLD_BRIEF, render, start, studioWorkflow } from "../src/index.ts";

test("private artifact export and sample-accurate audiovisual verify decoded bytes", async (context) => {
  const bundle = render(start(draft(FOLD_BRIEF), "folded-forms", 14));
  assert.equal(bundle.status, "rendered");
  assert.throws(
    () => saveStudioBundle(bundle, sha256("stale receipt"), tmpdir()),
    /unapproved_evidence/u,
  );
  if (isInsideWorkTree(tmpdir())) {
    context.skip("no temporary directory outside a Git worktree");
    return;
  }
  const root = mkdtempSync(join(tmpdir(), "studio-test-"));
  context.after(() => rmSync(root, { force: true, recursive: true }));
  const saved = saveStudioBundle(bundle, bundle.receipt.digest, root);
  const recorded = readFileSync(join(saved.localDirectory, "evidence.json"), "utf8");
  assert.match(recorded, new RegExp(saved.digest, "u"));
  assert.ok(!recorded.includes(FOLD_BRIEF));
  assert.deepEqual(readFileSync(join(saved.localDirectory, "scene.glb")), bundle.mesh);
  if (process.platform !== "win32") {
    assert.equal(statSync(saved.localDirectory).mode & 0o777, 0o700);
    assert.equal(statSync(join(saved.localDirectory, "evidence.json")).mode & 0o777, 0o600);
  }
  if (!existsSync("/usr/bin/ffmpeg") || !existsSync("/usr/bin/ffprobe")) {
    context.skip("local FFmpeg/ffprobe missing");
    return;
  }

  // Two synthetic sample markers in each channel. No recordings or devices.
  const sampleRate = 48000;
  const frames = 800;
  const wav = Buffer.alloc(44 + frames * 4);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(2, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 4, 28);
  wav.writeUInt16LE(4, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(frames * 4, 40);
  wav.writeInt16LE(250, 44);
  wav.writeInt16LE(-451, wav.length - 2);
  const audio = {
    wav,
    sampleRate,
    audioDigest: sha256(wav),
    audioRightsDigest: sha256("markers"),
  } as const;
  const approved = buildWorkflow(bundle.approval, studioWorkflow(bundle.program.seed, audio));
  const signal = new AbortController().signal;
  await assert.rejects(
    renderAudiovisual(bundle, audio, approved.digest, () => false, root, signal),
    /dispatch_denied/u,
  );
  const result = await renderAudiovisual(
    bundle,
    audio,
    approved.digest,
    (workflow) => workflow.soundtrack?.rightsDigest === audio.audioRightsDigest,
    root,
    signal,
  );
  assert.equal(result.evidence.videoFrames, 72);
  assert.equal(result.evidence.samples, 288000);
  assert.equal(result.evidence.paddedSamples, 288000 - frames);
  assert.equal(result.evidence.artifact, sha256(result.bytes));
});
