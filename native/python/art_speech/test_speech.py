from dataclasses import replace
import unittest

from speech import ClipGrant, Request, Segment, SpeechError, confirm, correct, fixture_payload, transcribe_local

REQUEST = Request("clip_1", "artist_brief", "es", 3000, 2048, 100)


class Tests(unittest.TestCase):
    def setUp(self):
        self.opened = self.released = self.decoded = 0
        self.permitted = True
        self.cancelled = False
        self.time = 0

    def open(self, handle, purpose):
        self.assertEqual((handle, purpose), ("clip_1", "artist_brief"))
        self.opened += 1

        def release():
            self.released += 1

        return ClipGrant(3000, self.permitted, release)

    def transcript(self, *segments, request=REQUEST):
        def decode(handle, language):
            self.assertEqual((handle, language), ("clip_1", "es"))
            self.decoded += 1
            yield from segments
        return transcribe_local(request, self.open, decode, lambda: self.time, lambda: self.cancelled)

    def test_silence_is_an_empty_draft(self):
        draft = self.transcript()
        self.assertEqual(draft.non_speech, ((0, 3000),))
        with self.assertRaisesRegex(SpeechError, "transcript_needs_review"):
            confirm(draft, draft.revision)
        self.assertEqual(self.released, 1)

    def test_code_switch_number_negation_and_review(self):
        draft = self.transcript(
            Segment(50, 900, "es", "treinta formas azules", "number", ("trece formas azules",)),
            Segment(1100, 1600, "en", "use no red"),
            Segment(2000, 2200, "fr", "scène 3d", "term", ("scène 3d",)),
        )
        self.assertEqual([s.language for s in draft.segments], ["es", "en", "fr"])
        payload = fixture_payload(draft)
        self.assertEqual(payload["evidenceClass"], "synthetic")
        self.assertEqual(payload["segments"][0]["id"], "segment-1")
        self.assertEqual(payload["segments"][1]["text"], "use no red")
        self.assertEqual(draft.non_speech, ((0, 50), (900, 1100), (1600, 2000), (2200, 3000)))
        updated = correct(draft, 1, 0, "trece formas azules")
        self.assertEqual(updated.segments[1], draft.segments[1])
        with self.assertRaisesRegex(SpeechError, "transcript_needs_review"):
            confirm(updated, 2)
        revised = correct(updated, 2, 2, "scène 3d")
        self.assertEqual(confirm(revised, 3), "trece formas azules, use no red, scène 3d")
        with self.assertRaisesRegex(SpeechError, "stale_transcript"):
            confirm(revised, 1)

    def test_duplicates_and_clipped_overlap_require_review(self):
        first = Segment(0, 700, "es", "formas")
        result = self.transcript(first, first, Segment(500, 1400, "en", "no re", "clipped"))
        self.assertEqual(len(result.segments), 2)
        self.assertEqual((result.segments[1].start_ms, result.segments[1].ambiguity), (700, "overlap"))
        with self.assertRaisesRegex(SpeechError, "transcript_needs_review"):
            confirm(result, 1)

    def test_invalid_cancelled_and_denied_do_not_decode(self):
        with self.assertRaisesRegex(SpeechError, "invalid_request"):
            self.transcript(request=replace(REQUEST, clip_handle="../unapproved"))
        self.cancelled = True
        with self.assertRaisesRegex(SpeechError, "cancelled"):
            self.transcript()
        self.assertEqual(self.opened, 0)
        self.cancelled = False
        self.permitted = False
        with self.assertRaisesRegex(SpeechError, "denied"):
            self.transcript()
        self.assertEqual((self.decoded, self.released), (0, 1))

    def test_decoder_failures_release_the_grant(self):
        with self.assertRaisesRegex(SpeechError, "transcript_limit"):
            self.transcript(Segment(1, 5, "en", "too long"), request=replace(REQUEST, max_memory_bytes=1))
        self.assertEqual(self.released, 1)
