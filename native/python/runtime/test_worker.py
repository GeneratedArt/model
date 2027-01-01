import subprocess
import sys
import unittest

from worker import HERE, decode, encode
import json

HEADER = {"protocol_version": 1, "request_id": "worker-test"}
MANIFEST = json.loads((HERE / "fixtures/studio-manifest.json").read_bytes())
IDENTITY = {key: MANIFEST[key] for key in ("model_id", "revision", "artifact_digest", "tokenizer_digest")}
CALL = {
    **HEADER, "type": "invoke", "identity": {"adapter_id": "fixture", **IDENTITY},
    "operation": "generate", "messages": [{"role": "user", "content": "palette"}],
    "context_limit": 128, "max_output_tokens": 16, "deadline_ms": 1000,
}


class WorkerTests(unittest.TestCase):
    def exchange(self, wire):
        with subprocess.Popen(
            [sys.executable, "-I", "-B", str(HERE / "worker.py")],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env={},
        ) as process:
            process.stdin.write(wire)
            process.stdin.flush()
            code = process.wait(5)
            self.assertEqual(process.stderr.read(), b"")
            return code, [decode(line) for line in process.stdout.readlines()]

    def test_scoped_fixture_and_capability(self):
        code, replies = self.exchange(encode({**HEADER, "type": "probe"}))
        self.assertEqual(code, 0)
        self.assertEqual(replies, [{**HEADER, "type": "capabilities", "backend": "fixture",
                                    "status": "synthetic", "devices": ["cpu"]}])
        code, replies = self.exchange(encode(CALL))
        self.assertEqual(code, 0)
        self.assertEqual("".join(chunk["text"] for chunk in replies[:-1]), "#123C53 #EAB64A #F4F0E7")
        self.assertEqual(replies[-1]["evidence_class"], "synthetic")

    def test_version_identity_backend_cap_and_cancellation(self):
        self.assertEqual(self.exchange(encode(CALL).replace(b'"protocol_version":1', b'"protocol_version":2')), (2, []))
        for change, expected in (
            ({"identity": {**CALL["identity"], "artifact_digest": "0" * 64}}, "artifact_mismatch"),
            ({"identity": {**CALL["identity"], "adapter_id": "mlx"}}, "unavailable"),
            ({"context_limit": 1}, "context_overflow"),
        ):
            with self.subTest(expected=expected):
                self.assertEqual(self.exchange(encode({**CALL, **change})),
                                 (0, [{**HEADER, "type": "error", "code": expected}]))
        cancel = encode({**HEADER, "type": "cancel"})
        self.assertEqual(self.exchange(encode(CALL) + cancel),
                         (0, [{**HEADER, "type": "error", "code": "cancelled"}]))
