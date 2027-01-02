from hashlib import sha256
from io import BytesIO
import json
import unittest

from local_decoders import PythonWhisper
from offline_worker import run_worker, worker_identity
from speech import SpeechError

PCM = b"\x00\x40" * 1600
DIGEST = "sha256:" + sha256(PCM).hexdigest()


class ScriptedModel:
    def transcribe(self, audio, **options):
        self.audio = audio
        assert bytes(audio) == PCM
        assert options["language"] is None
        return {"language": "es", "segments": [
            {"start": 0.01, "end": 0.05, "text": "trece pájaros", "avg_logprob": -0.5},
            {"start": 0.05, "end": 0.1, "text": "sin rojo", "avg_logprob": -0.5},
        ]}


class WorkerTests(unittest.TestCase):
    def setUp(self):
        self.approval = {
            "schemaVersion": 1, "purpose": "artist_brief", "expiresAtMs": 9000,
            "modelVersion": "fixture-model", "runtimeVersion": "fixture-runtime", "torchVersion": "2.6.0+cpu",
            "hostNetNamespace": "net:[321]",
            "decoderDigest": worker_identity(),
            "assets": dict.fromkeys(("gpt2.tiktoken", "multilingual.tiktoken", "mel_filters.npz"), DIGEST),
            "checkpoint": {"path": "/private/model", "sha256": DIGEST},
            "license": {"path": "/private/license", "sha256": DIGEST},
            "maxMemoryBytes": 1024**3, "maxDurationMs": 1000, "wallMs": 2000,
        }
        self.header = {"schemaVersion": 1, "clipHandle": "fixture", "language": None,
                       "pcmBytes": len(PCM), "pcmDigest": DIGEST}
        self.model = ScriptedModel()
        self.prepared = 0

    def prepare(self, _, profile):
        self.prepared += 1
        return PythonWhisper(profile, self.model, lambda: 1024, normalize=lambda pcm: memoryview(pcm))

    def run_fixture(self, pcm=PCM, *, isolated=lambda _: None):
        frame = BytesIO(json.dumps(self.header).encode() + b"\n" + pcm)
        return run_worker(self.approval, frame, isolated=isolated, prepare=self.prepare, clock=lambda: 10)

    def test_digest_binds_timed_fixture_and_tears_down_pcm(self):
        payload = self.run_fixture()
        self.assertEqual(payload["pcmDigest"], DIGEST)
        self.assertEqual(payload["clipHandle"], "fixture")
        first, second = payload["result"]["segments"]
        self.assertEqual((first["language"], first["startMs"], first["endMs"]), ("es", 10, 50))
        self.assertEqual(first["alternatives"], ["treinta pájaros"])
        self.assertEqual(second["ambiguity"], "exclusion")
        self.assertEqual(self.prepared, 1)
        self.assertFalse(any(self.model.audio))

    def test_bad_input_never_prepares_checkpoint(self):
        for pcm, reason in ((b"\x00" * len(PCM), "audio_identity_differs"), (PCM[:-1], "truncated_audio"),
                            (PCM + b"\x00", "trailing_audio")):
            with self.subTest(reason=reason), self.assertRaisesRegex(SpeechError, reason):
                self.run_fixture(pcm)
        self.assertEqual(self.prepared, 0)

    def test_missing_isolation_or_expired_grant_denies_before_checkpoint(self):
        def denied(_):
            raise SpeechError("offline_worker_required")

        with self.assertRaisesRegex(SpeechError, "offline_worker_required"):
            self.run_fixture(isolated=denied)
        self.approval["expiresAtMs"] = 10
        with self.assertRaisesRegex(SpeechError, "worker_approval_ended"):
            self.run_fixture()
        self.assertEqual(self.prepared, 0)
