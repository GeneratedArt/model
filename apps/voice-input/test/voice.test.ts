import assert from "node:assert/strict";
import { test } from "node:test";
import { parseBrief } from "../../../native/contracts/src/artist-brief/parser.ts";
import {
  approveBrief,
  semanticControls,
} from "../../../native/contracts/src/artist-brief/brief.ts";
import { type Clip, type Consent, type Segment, VoiceInput } from "../src/voice.ts";

const consent: Consent = { purpose: "artist_brief", transcribe: true, expiresAtMs: 100 };
const segments: readonly Segment[] = [
  {
    id: "centre",
    startMs: 0,
    endMs: 50,
    language: "en",
    text: "keep the centre fixed",
    ambiguity: null,
    alternatives: [],
  },
  {
    id: "motion",
    startMs: 60,
    endMs: 140,
    language: "en",
    text: "slow the outer layers",
    ambiguity: null,
    alternatives: [],
  },
  {
    id: "exclude",
    startMs: 160,
    endMs: 220,
    language: "en",
    text: "use red",
    ambiguity: "exclusion",
    alternatives: ["use no red"],
  },
];

function fixture(
  transcribe?: (handle: string, signal: AbortSignal) => Promise<readonly Segment[]>,
) {
  const counts = { opens: 0, stop: 0, paused: 0, resumed: 0, finish: 0, transcribe: 0, dispose: 0 };
  const clip: Clip = {
    handle: "opaque",
    format: "pcm16",
    channels: 1,
    durationMs: 250,
    bytes: 8000,
    dispose: () => {
      counts.dispose++;
    },
  };
  let timer: (() => void) | null = null;
  const voice = new VoiceInput({
    now: () => 0,
    after: (_ms, fn) => {
      timer = fn;
      return () => {
        timer = null;
      };
    },
    capture: async () => {
      counts.opens++;
      return {
        pause: () => {
          counts.paused++;
        },
        resume: () => {
          counts.resumed++;
        },
        stop: () => {
          counts.stop++;
        },
        finish: async () => {
          counts.finish++;
          return clip;
        },
      };
    },
    transcribe: async (handle, signal) => {
      assert.equal(handle, "opaque");
      counts.transcribe++;
      return {
        segments: await (transcribe?.(handle, signal) ?? segments),
        nonSpeech: [
          [50, 60],
          [140, 160],
          [220, 250],
        ],
        evidenceClass: "synthetic",
        modelVersion: "synthetic-segments-v1",
        runtimeVersion: "fixture-v1",
      };
    },
  });
  return {
    voice,
    clip,
    counts,
    expire: () => {
      timer?.();
    },
  };
}

test("explicit keyboard-equivalent toggle and review preserve unrelated controls", async () => {
  const { voice, counts } = fixture();
  assert.equal(counts.opens, 0);
  await voice.toggle(consent);
  assert.equal(voice.status().label, "Recording");
  assert.equal(voice.status().ariaLive, "polite");
  voice.togglePause();
  assert.equal(voice.status().state, "paused");
  voice.togglePause();
  await Promise.all([voice.toggle(consent), voice.stop()]);
  const review = voice.draft()!;
  assert.equal(counts.finish, 1);
  assert.equal(counts.dispose, 1);
  assert.throws(() => voice.accept(review.revision), /transcript_needs_review/u);
  voice.correct(review.revision, "exclude", "use no red");
  const next = voice.draft()!;
  assert.deepEqual(next.segments.slice(0, 2), review.segments.slice(0, 2));
  assert.throws(() => voice.accept(review.revision), /stale_transcript/u);
  const result = voice.accept(next.revision);
  const brief = approveBrief(
    parseBrief(result.text, result.language, result.mode, result.corrected),
    1,
  );
  assert.deepEqual(semanticControls(brief.brief), {
    centreFixed: true,
    outerSpeed: 50,
    excludedColours: ["red"],
  });
  assert.equal(
    brief.brief.features.find(({ field }) => field === "excludedColours")?.origin,
    "corrected",
  );
  assert.equal(voice.draft(), null);
});

test("denial and oversized local clips trigger no device or decoder work", async () => {
  const { voice, counts, clip } = fixture();
  await voice.begin({ ...consent, transcribe: false });
  await voice.useLocalClip({ ...clip, bytes: 16_000_000 }, consent);
  assert.equal(voice.status().state, "denied");
  assert.deepEqual([counts.opens, counts.transcribe, counts.dispose], [0, 0, 1]);
});

test("discard closes an in-flight clip and ignores a late transcript", async () => {
  let complete!: (result: readonly Segment[]) => void;
  let observed: AbortSignal | undefined;
  const { voice, counts, clip } = fixture(async (_handle, signal) => {
    observed = signal;
    return new Promise((resolve) => {
      complete = resolve;
    });
  });
  const work = voice.useLocalClip(clip, consent);
  voice.discard();
  assert.equal(observed?.aborted, true);
  complete(segments);
  await work;
  assert.equal(voice.status().state, "discarded");
  assert.deepEqual([voice.draft(), counts.dispose], [null, 1]);
});

test("permission expiry stops capture without starting transcription", async () => {
  const { voice, counts, expire } = fixture();
  await voice.begin(consent);
  expire();
  await voice.stop();
  assert.deepEqual([voice.status().state, counts.stop, counts.transcribe], ["discarded", 1, 0]);
});

test("undo restores the uncertainty after correction", async () => {
  const { voice, clip } = fixture();
  await voice.useLocalClip(clip, consent);
  voice.correct(voice.draft()!.revision, "exclude", "use no red");
  assert.equal(voice.undoCorrection(voice.draft()!.revision), true);
  assert.throws(() => voice.accept(voice.draft()!.revision), /transcript_needs_review/u);
});

test("late device permission is closed immediately after discard", async () => {
  let complete!: (device: {
    pause(): void;
    resume(): void;
    stop(): void;
    finish(): Promise<Clip>;
  }) => void;
  let stopped = 0;
  const voice = new VoiceInput({
    now: () => 0,
    after: () => () => undefined,
    capture: async () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
    transcribe: async () => assert.fail(),
  });
  const requested = voice.begin(consent);
  voice.discard();
  complete({
    pause: () => undefined,
    resume: () => undefined,
    stop: () => {
      stopped++;
    },
    finish: async () => assert.fail(),
  });
  await requested;
  assert.equal(stopped, 1);
  assert.equal(voice.status().state, "discarded");
});

test("the voice concept boundary keeps review, approval and selection separate", async () => {
  const { voice, clip, counts } = fixture();
  const { VoiceConcept } = await import("../src/concept.ts");
  const session = new VoiceConcept(voice);
  await voice.useLocalClip(clip, consent);
  const draft = voice.draft()!;
  const preview = session.previewVoice(draft.revision);
  assert.equal(preview.intent.status, "draft");
  assert.equal(preview.intent.inputMode, "voice_draft");
  assert.deepEqual(preview.uncertainSegments, ["exclude"]);
  assert.throws(() => session.acceptTranscript(draft.revision), /transcript_needs_review/u);
  voice.correct(draft.revision, "exclude", "use no red");
  const reviewed = session.acceptTranscript(voice.draft()!.revision);
  assert.equal(counts.dispose, 1);
  assert.equal(reviewed.intent.approvalDigest, null);
  const rev = reviewed.intent.revision;
  assert.throws(() => session.select(rev, "flow-lines"), /brief_needs_approval/u);
  const choices = session.approve(rev);
  assert.equal(choices.directions.length, 3);
  const output = session.select(rev, "folded-forms");
  assert.deepEqual(output.intent.controls.appearance.excludedColours, ["red"]);
  assert.equal(output.intent.controls.movement.outerSpeed, 50);
  assert.equal(output.intent.controls.composition.centreFixed, true);
  assert.equal(
    output.intent.provenance.find((entry) => entry.field === "excludedColours")?.origin,
    "corrected",
  );
  assert.equal(session.approvedOutput(rev, output.selectionDigest).intent.status, "approved");
  session.rejectDirections(rev);
  assert.throws(() => session.approvedOutput(rev, output.selectionDigest), /stale_selection/u);
  const revision = session.revise(rev, "no flashing, tres pájaros, calm", "es");
  assert.equal(revision.intent.controls.subject.subject, "bird");
  assert.throws(() => session.approve(rev), /stale_brief/u);
});

test("observed decoder claims need the verified local host port", async () => {
  const info = fixture();
  let disposed = 0;
  const clip = {
    ...info.clip,
    dispose: () => {
      disposed++;
    },
  };
  const makeVoice = (verify: boolean) =>
    new VoiceInput({
      now: () => 0,
      after: () => () => undefined,
      capture: async () => assert.fail(),
      ...(verify ? { verifyLocal: (handle: string) => handle === clip.handle } : {}),
      transcribe: async () => ({
        schemaVersion: 1,
        evidenceClass: "observed",
        modelVersion: "fixture-local",
        runtimeVersion: "fixture-host",
        segments: [
          ...segments.slice(0, 2),
          {
            ...segments[2]!,
            uncertainty: { kind: "decoder_log_probability", value: -0.5 },
          },
        ],
        nonSpeech: [
          [50, 60],
          [140, 160],
          [220, 250],
        ],
      }),
    });
  const refused = makeVoice(false);
  await refused.useLocalClip(clip, consent);
  assert.equal(refused.status().state, "denied");
  const allowed = makeVoice(true);
  await allowed.useLocalClip(clip, consent);
  assert.equal(allowed.status().state, "review");
  assert.deepEqual(allowed.draft()?.segments[2]?.uncertainty, {
    kind: "decoder_log_probability",
    value: -0.5,
  });
  assert.equal(disposed, 2);
});
