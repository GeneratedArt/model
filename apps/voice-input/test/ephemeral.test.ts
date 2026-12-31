import assert from "node:assert/strict";
import { test } from "node:test";
import { EphemeralAudio } from "../src/pcm.ts";
import { recordingControls } from "../src/gestures.ts";
import { type Capture, type Consent, VoiceInput } from "../src/voice.ts";

function wave() {
  const input = Buffer.alloc(44 + 3200);
  input.write("RIFF", 0);
  input.writeUInt32LE(input.length - 8, 4);
  input.write("WAVEfmt ", 8);
  input.writeUInt32LE(16, 16);
  input.writeUInt16LE(1, 20);
  input.writeUInt16LE(1, 22);
  input.writeUInt32LE(16000, 24);
  input.writeUInt32LE(32000, 28);
  input.writeUInt16LE(2, 32);
  input.writeUInt16LE(16, 34);
  input.write("data", 36);
  input.writeUInt32LE(3200, 40);
  input.fill(23, 44);
  return input;
}

test("aborting an admitted WAV clip immediately zeros its leased PCM", async () => {
  const audio = new EphemeralAudio();
  const original = wave();
  const clip = audio.importWave(original);
  assert.equal(clip.durationMs, 100);
  const controller = new AbortController();
  const gate = Promise.withResolvers<string>();
  let seen: Uint8Array | undefined;
  const processing = audio.use(clip.handle, controller.signal, async (bytes) => {
    seen = bytes;
    return gate.promise;
  });
  assert.equal(seen?.[0], 23);
  await assert.rejects(
    audio.use(clip.handle, new AbortController().signal, async () => ""),
    /invalid_audio_handle/u,
  );
  controller.abort();
  assert.ok(seen.every((byte) => byte === 0));
  assert.equal(original[44], 23);
  gate.resolve("too late");
  await assert.rejects(processing, { name: "AbortError" });
  clip.dispose();
  await assert.rejects(
    audio.use(clip.handle, new AbortController().signal, async () => ""),
    /invalid_audio_handle/u,
  );
  const malformed = wave();
  malformed.writeUInt16LE(2, 22);
  assert.throws(() => audio.importWave(malformed), /unsupported_wave_profile/u);
});

test("releasing push-to-talk while a request is pending closes a late capture", async () => {
  const request = Promise.withResolvers<Capture>();
  const consent: Consent = { purpose: "artist_brief", transcribe: true, expiresAtMs: 200 };
  let opens = 0;
  let stops = 0;
  const voice = new VoiceInput({
    now: () => 0,
    after: () => () => undefined,
    capture: async () => {
      opens++;
      return request.promise;
    },
    transcribe: async () => assert.fail(),
  });
  const controls = recordingControls(voice);
  await controls.press(consent, true);
  assert.equal(opens, 0);
  const work = controls.press(consent, false);
  await controls.release();
  request.resolve({
    pause: () => undefined,
    resume: () => undefined,
    stop: () => {
      stops++;
    },
    finish: async () => assert.fail(),
  });
  await work;
  assert.equal(stops, 1);
  assert.equal(voice.status().state, "discarded");
});
