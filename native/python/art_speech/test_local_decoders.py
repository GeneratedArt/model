from dataclasses import replace
import unittest

from local_decoders import PythonWhisper, WhisperCpp
from speech import ClipGrant, DecoderProfile, Request, Segment, SpeechError, confirm, correct, transcript_payload, transcribe_verified

PROFILE = DecoderProfile("whisper-python", "fixture-weights", "fixture-runtime", "sha256:" + "a"*64, "sha256:" + "b"*64)
REQUEST = Request("local_clip", "artist_brief", "fr-CA", 100, 100_000, 50)


class LocalDecoderTests(unittest.TestCase):
    def setUp(self):
        self.opened = self.released = self.decoded = 0
        self.bytes = bytearray(b"\x00\x40" * 1600)
        self.allowed = True
        self.now = 0

    def open(self, handle, purpose):
        self.assertEqual((handle, purpose), ("local_clip", "artist_brief"))
        self.opened += 1
        def release():
            self.released += 1
            self.bytes[:] = bytes(len(self.bytes))
        return ClipGrant(100, True, release, memoryview(self.bytes))

    def local(self, decoder, request=REQUEST):
        return transcribe_verified(request, self.open, decoder, lambda _, profile: self.allowed,
                                   lambda: self.now, lambda: False)

    def test_prepared_python_model_receives_original_language_and_critical_review(self):
        parent = self
        class Model:
            def transcribe(self, audio, **options):
                parent.decoded += 1
                parent.assertEqual(audio, 3200)
                parent.assertEqual(options["task"], "transcribe")
                parent.assertEqual(options["language"], "fr")
                parent.assertIs(options["condition_on_previous_text"], False)
                return {"language": "fr", "segments": [
                    {"start": 0.01, "end": 0.06, "text": " sans rouge ", "avg_logprob": -0.02},
                    {"start": 0.07, "end": 0.09, "text": "[music]"},
                ]}
        decoder = PythonWhisper(PROFILE, Model(), lambda: 10_000, normalize=lambda pcm: len(pcm))
        text = self.local(decoder)
        self.assertEqual(text.segments[0].ambiguity, "exclusion")
        self.assertEqual(text.non_speech, ((0, 10), (60, 100)))
        payload = transcript_payload(text)
        self.assertEqual(payload["schemaVersion"], 1)
        self.assertEqual(payload["segments"][0]["uncertainty"]["kind"], "decoder_log_probability")
        self.assertEqual((self.opened, self.decoded, self.released), (1, 1, 1))
        self.assertFalse(any(self.bytes))
        with self.assertRaisesRegex(SpeechError, "transcript_needs_review"):
            confirm(text, 1)
        fixed = correct(text, 1, 0, "sans rouge")
        self.assertIsNone(fixed.segments[0].decoder_log_probability)
        self.assertEqual(confirm(fixed, 2), "sans rouge")

    def test_denial_and_pcm_silence_never_call_the_engine(self):
        def decode(*_):
            self.fail("decoder must not start")
        decoder = WhisperCpp(replace(PROFILE, backend="whisper-cpp"), decode, lambda: None)
        self.allowed = False
        with self.assertRaisesRegex(SpeechError, "local_runtime_unverified"):
            self.local(decoder)
        self.assertEqual((self.opened, self.released), (0, 0))
        self.allowed = True
        self.bytes[:] = bytes(len(self.bytes))
        self.assertEqual(self.local(decoder).segments, ())
        self.assertEqual(self.released, 1)

    def test_cpp_binding_marks_code_switch_and_refuses_peak_or_expired_work(self):
        def decode(pcm, language, check):
            self.assertTrue(pcm.readonly)
            for segment in (Segment(0, 20, "es", "trece"), Segment(20, 60, "en", "WGSL")):
                check()
                yield segment
        profile = replace(PROFILE, backend="whisper-cpp")
        decoder = WhisperCpp(profile, decode, lambda: 10_000)
        self.assertEqual([seg.ambiguity for seg in self.local(decoder).segments], ["number", "term"])
        self.bytes[:] = b"\x00\x40" * 1600
        with self.assertRaisesRegex(SpeechError, "decoder_memory_unverified"):
            self.local(WhisperCpp(profile, decode, lambda: 100_001))
        self.assertEqual(self.released, 2)

    def test_late_revocation_discards_before_return_and_zeros_audio(self):
        def decode(*_):
            yield Segment(0, 20, "en", "quiet storm")
            self.allowed = False
        decoder = WhisperCpp(replace(PROFILE, backend="whisper-cpp"), decode, lambda: 2048)
        with self.assertRaisesRegex(SpeechError, "local_runtime_unverified"):
            self.local(decoder)
        self.assertEqual(self.released, 1)
        self.assertFalse(any(self.bytes))
