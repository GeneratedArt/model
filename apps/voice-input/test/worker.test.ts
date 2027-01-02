import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "../../../packages/contracts/src/index.ts";
import { bindPcmCapture } from "../src/capture.ts";
import { VoiceConcept } from "../src/concept.ts";
import { EphemeralAudio } from "../src/pcm.ts";
import { VoiceInput, type Consent } from "../src/voice.ts";
import {
  bindSpeechWorker,
  type SpeechWorkerGrant,
  type SupervisedSpeechHost,
} from "../src/worker.ts";

const consent: Consent = { purpose: "artist_brief", transcribe: true, expiresAtMs: 2000 };
const fixture: SpeechWorkerGrant = {
  purpose: "artist_brief",
  decoderDigest: sha256("fixture decoder"),
  checkpointDigest: sha256("fixture weights"),
  modelVersion: "fixture-model",
  runtimeVersion: "fixture-runtime",
  expiresAtMs: 3000,
  memoryBytes: 2 ** 30,
  wallMs: 2000,
};

function setup(change?: (reply: Record<string, unknown>, cancel: () => void) => boolean) {
  const audio = new EphemeralAudio();
  let active: SpeechWorkerGrant | null = fixture;
  let received: Uint8Array | undefined;
  const run: SupervisedSpeechHost["run"] = async ({ header, pcm }, grant, signal) => {
    received = pcm;
    signal.throwIfAborted();
    const frame = JSON.parse(new TextDecoder().decode(header)) as {
      clipHandle: string;
      pcmDigest: string;
      pcmBytes: number;
      language: string | null;
    };
    assert.deepEqual(grant, fixture);
    assert.equal(frame.pcmDigest, sha256(pcm));
    assert.equal(frame.pcmBytes, pcm.byteLength);
    assert.equal(frame.language, null);
    const payload = {
      schemaVersion: 1,
      clipHandle: frame.clipHandle,
      pcmDigest: frame.pcmDigest,
      decoderDigest: fixture.decoderDigest,
      checkpointDigest: fixture.checkpointDigest,
      elapsedMs: 12,
      peakMemoryBytes: 1024,
      result: {
        schemaVersion: 1,
        evidenceClass: "observed",
        modelVersion: fixture.modelVersion,
        runtimeVersion: fixture.runtimeVersion,
        segments: [
          {
            id: "s1",
            startMs: 0,
            endMs: 10,
            language: "en",
            text: "keep the centre fixed",
            ambiguity: null,
            alternatives: [],
          },
          {
            id: "s2",
            startMs: 10,
            endMs: 20,
            language: "en",
            text: "use no red",
            ambiguity: "exclusion",
            alternatives: [],
          },
        ],
        nonSpeech: [[20, 32]],
      },
    };
    return {
      payload,
      stopped:
        change?.(payload, () => {
          active = null;
        }) ?? true,
      observedLocal: true,
    };
  };
  const time = () => 10;
  const bridge = bindSpeechWorker(audio, { current: () => active, run }, time);
  const voice = new VoiceInput({
    ...bridge,
    now: time,
    after: () => () => undefined,
    capture: () => Promise.reject(new Error("capture prohibited in tests")),
  });
  return { audio, bridge, voice, received: () => received };
}

test("worker fixture binds the exact PCM, grant and teardown to the consented transcript", async () => {
  const { audio, bridge, voice, received } = setup();
  const clip = audio.store(new Uint8Array(1024).fill(4));
  const result = await bridge.transcribe(clip.handle, new AbortController().signal);
  assert.equal(bridge.verifyLocal?.(clip.handle, result), true);
  assert.equal(bridge.verifyLocal(clip.handle, structuredClone(result)), false);
  assert.equal(
    received()?.every((byte) => byte === 0),
    true,
  );
  await assert.rejects(
    bridge.transcribe(clip.handle, new AbortController().signal),
    /invalid_audio_handle/u,
  );
  await voice.useLocalClip(audio.store(new Uint8Array(1024).fill(4)), consent);
  const concept = new VoiceConcept(voice);
  const draft = voice.draft()!;
  assert.throws(() => concept.acceptTranscript(draft.revision), /transcript_needs_review/u);
  voice.acknowledge(draft.revision, "s2");
  const next = voice.draft()!;
  assert.deepEqual(next.segments[0], draft.segments[0]);
  assert.equal(next.segments[1]?.text, "use no red");
  const accepted = concept.acceptTranscript(next.revision);
  assert.equal(accepted.intent.controls.composition.centreFixed, true);
  assert.deepEqual(accepted.intent.controls.appearance.excludedColours, ["red"]);
});

test("wrong clip identity, missing teardown and revocation suppress a transcript and clear the lease", async () => {
  const failures: NonNullable<Parameters<typeof setup>[0]>[] = [
    (body) => {
      body["checkpointDigest"] = sha256("wrong");
      return true;
    },
    () => false,
    (_body, cancel) => {
      cancel();
      return true;
    },
  ];
  for (const fail of failures) {
    const { audio, voice, received } = setup(fail);
    await voice.useLocalClip(audio.store(new Uint8Array(1024).fill(4)), consent);
    assert.equal(voice.draft(), null);
    assert.equal(voice.status().state, "denied");
    assert.equal(
      received()?.every((byte) => byte === 0),
      true,
    );
  }
});

test("private WAV import opens only after consent and wipes the owned input", async () => {
  const { audio, voice } = setup();
  const wave = new Uint8Array(1024).fill(4);
  let reads = 0;
  const read = async () => {
    reads++;
    return wave;
  };
  const load = (data: Uint8Array) => audio.store(data);
  await voice.useLocalWave(read, load, { ...consent, transcribe: false });
  assert.equal(reads, 0);
  await voice.useLocalWave(read, load, consent);
  assert.equal(reads, 1);
  assert.equal(
    wave.every((byte) => byte === 0),
    true,
  );
  assert.equal(voice.status().state, "review");
});

test("device PCM is bounded, paused samples are omitted, and dropout closes the device", async () => {
  const audio = new EphemeralAudio();
  let accept!: (frame: Float32Array) => void;
  let lost!: () => void;
  let closed = 0;
  const capture = bindPcmCapture(audio, async (onFrame, onLost) => {
    accept = onFrame;
    lost = onLost;
    return {
      sampleRate: 16_000,
      channels: 1,
      close: () => {
        closed++;
      },
    };
  });
  const session = await capture(new AbortController().signal, () => undefined);
  const input = new Float32Array(16).fill(0.5);
  accept(input);
  assert.equal(
    input.every((sample) => sample === 0),
    true,
  );
  session.pause();
  accept(new Float32Array(16).fill(1));
  session.resume();
  const clip = await session.finish();
  assert.equal(closed, 1);
  assert.equal(clip.durationMs, 1);
  await audio.use(clip.handle, new AbortController().signal, async (pcm) => {
    assert.equal(new DataView(pcm.buffer, pcm.byteOffset).getInt16(0, true), 16383);
  });

  const controller = new AbortController();
  const interrupted = await capture(controller.signal, () => undefined);
  lost();
  controller.abort();
  assert.equal(closed, 2);
  await assert.rejects(interrupted.finish(), /capture_ended/u);

  const exhausted = await capture(new AbortController().signal, () => undefined);
  accept(new Float32Array(60_000 * 16 + 1));
  assert.equal(closed, 3);
  await assert.rejects(exhausted.finish(), /capture_ended/u);
});

test("capture connection loss immediately denies the session without calling the worker", async () => {
  const audio = new EphemeralAudio();
  let disconnect = () => undefined;
  let closed = 0;
  let called = 0;
  const voice = new VoiceInput({
    now: () => 10,
    after: () => () => undefined,
    capture: bindPcmCapture(audio, async (accept, lost) => {
      disconnect = () => {
        lost();
        return undefined;
      };
      accept(new Float32Array(16).fill(0.5));
      return {
        sampleRate: 16_000,
        channels: 1,
        close: () => {
          closed++;
        },
      };
    }),
    transcribe: async () => {
      called++;
      throw new Error("worker should not run");
    },
  });
  await voice.begin(consent);
  assert.equal(voice.status().state, "recording");
  disconnect();
  assert.equal(voice.status().state, "denied");
  await voice.stop();
  assert.equal(called, 0);
  assert.equal(closed, 1);
});
