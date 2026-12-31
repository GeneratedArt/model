import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { VoiceConcept } from "../src/concept.ts";
import { EphemeralAudio } from "../src/pcm.ts";
import { type SpeechResult, VoiceInput } from "../src/voice.ts";

const directory = fileURLToPath(new URL("../../../native/python/art_speech/", import.meta.url));
const fixture = `
import json
import sys
from speech import ClipGrant, Request, Segment, transcribe_local, transcript_payload
pcm = bytearray(sys.stdin.buffer.read(9601))
assert len(pcm) == 9600 and pcm[0] == 13
def release():
    pcm[:] = bytes(len(pcm))
request = Request(sys.argv[1], "artist_brief", "es", 300, 2048, 100)
draft = transcribe_local(request, lambda handle, purpose: ClipGrant(300, True, release),
    lambda handle, language: iter((
        Segment(0, 100, "es", "trece pájaros", "number", ("treinta pájaros",)),
        Segment(120, 200, "fr", "sans rouge"),
        Segment(220, 280, "en", "quiet storm"),
    )), lambda: 0, lambda: False)
assert not any(pcm)
print(json.dumps(transcript_payload(draft)))
`;

test("original multilingual fixture crosses the Python PCM boundary into an approved intent", async (t) => {
  const available = spawnSync("python3", ["-V"], { encoding: "utf8", timeout: 5000 });
  if (available.error && "code" in available.error && available.error.code === "ENOENT") {
    t.skip("python3 is unavailable");
    return;
  }
  assert.equal(available.status, 0);
  const local = new EphemeralAudio();
  const pcm = local.store(new Uint8Array(9600).fill(13));
  let leased: Uint8Array | undefined;
  const voice = new VoiceInput({
    now: () => 0,
    after: () => () => undefined,
    capture: async () => assert.fail(),
    transcribe: (handle, signal) =>
      local.use(handle, signal, async (bytes) => {
        leased = bytes;
        const result = spawnSync("python3", ["-B", "-c", fixture, handle], {
          cwd: directory,
          input: bytes,
          encoding: "utf8",
          timeout: 5000,
        });
        assert.equal(result.status, 0, result.stderr);
        return JSON.parse(result.stdout) as SpeechResult;
      }),
  });
  const session = new VoiceConcept(voice);
  await voice.useLocalClip(pcm, { purpose: "artist_brief", transcribe: true, expiresAtMs: 200 });
  assert.ok(leased?.every((byte) => byte === 0));
  const draft = voice.draft();
  assert.ok(draft);
  assert.deepEqual(
    draft.segments.map(({ language }) => language),
    ["es", "fr", "en"],
  );
  assert.throws(() => session.acceptTranscript(draft.revision), /transcript_needs_review/u);
  voice.correct(draft.revision, "segment-1", "trece pájaros");
  const ready = voice.draft();
  assert.ok(ready);
  const review = session.acceptTranscript(ready.revision);
  session.approve(review.intent.revision);
  const selection = session.select(review.intent.revision, "point-field");
  assert.equal(selection.intent.status, "approved");
  assert.equal(selection.intent.controls.subject.subjectCount, 13);
  assert.deepEqual(selection.intent.controls.appearance.excludedColours, ["red"]);
  assert.equal(
    selection.intent.provenance.find((entry) => entry.field === "subjectCount")?.origin,
    "corrected",
  );
});
