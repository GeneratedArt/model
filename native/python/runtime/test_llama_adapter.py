"""Synthetic tokenizer and manifest tests. No inference packages or weights are loaded."""

import errno
import hashlib
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from fixture_adapter import Chunk, FixtureError
from llama_adapter import fingerprint, generate, inspect_artifact, launch, open_regular, require_namespace, verified_model


class SplitTokenizer:
    def tokenize(self, content, *, add_bos, special):
        assert content == b"sketch" and add_bos and not special
        return [1, 2]

    def generate(self, prefix, *, temp, reset):
        assert prefix == [1, 2] and temp == 0.0 and reset
        yield from [3, 4, 5]

    def detokenize(self, tokens, *, prev_tokens):
        assert prev_tokens[0:2] == [1, 2]
        return {3: b"\xe2", 4: b"\x97\x8b"}[tokens[0]]

    def token_eos(self):
        return 5


class NeuralWireTests(unittest.TestCase):
    def test_split_utf8_reports_two_tokens_and_one_chunk(self):
        result = list(generate(SplitTokenizer(), "sketch", 8, 3, lambda: 0.0, lambda: None))
        self.assertEqual(result[0], Chunk(0, "○"))
        self.assertEqual((result[-1].output_tokens, result[-1].finish, result[-1].evidence_class),
                         (2, "stop", "synthetic"))

    def test_context_limit_precedes_engine_decode(self):
        with self.assertRaisesRegex(FixtureError, "context_overflow"):
            list(generate(SplitTokenizer(), "sketch", 3, 2, lambda: 0.0, lambda: None))

    def test_size_checks_and_no_links(self):
        with tempfile.TemporaryDirectory() as directory:
            original = Path(directory) / "fixture"
            original.write_bytes(b"GGUFsynthetic")
            (Path(directory) / "alias").symlink_to(original)
            with self.assertRaises(OSError):
                open_regular(Path(directory) / "alias")
            fd = open_regular(original)
            try:
                with self.assertRaisesRegex(FixtureError, "artifact_mismatch"):
                    fingerprint(fd, 4)
            finally:
                os.close(fd)

    @unittest.skipUnless(Path("/proc/self/ns/net").exists(), "Linux namespace evidence required")
    def test_current_namespace_is_refused_before_any_model_or_package_lookup(self):
        parent = os.readlink("/proc/self/ns/net")
        with self.assertRaisesRegex(FixtureError, "unavailable"):
            next(launch("/missing.gguf", "synthetic", parent, ("fixture", "digest"), {}, lambda: 0, lambda: False))

    def test_namespace_label_alone_cannot_admit_an_engine(self):
        with patch("llama_adapter.os.readlink", return_value="guest"), \
                patch("llama_adapter.socket.socket") as open_socket:
            with self.assertRaisesRegex(FixtureError, "unavailable"):
                require_namespace("host")
            open_socket.return_value.close.assert_called_once()

    def test_preflight_returns_size_from_digest_checked_descriptor(self):
        data = b"GGUFsynthetic"
        digest = hashlib.sha256(data).hexdigest()
        runtime = ("fixture", "runtime-fingerprint")
        denied = PermissionError(errno.EPERM, "fixture seccomp check")
        with tempfile.TemporaryDirectory() as directory, \
                patch("llama_adapter.package_identity", return_value=runtime), \
                patch("llama_adapter.os.readlink", return_value="guest"), \
                patch("llama_adapter.socket.socket", side_effect=denied), \
                patch("llama_adapter.socket.socketpair", side_effect=denied):
            artifact = Path(directory) / "fixture"
            artifact.write_bytes(data)
            self.assertEqual(inspect_artifact(artifact, digest, "host", runtime), len(data))
            fd, _ = verified_model(artifact, digest, runtime)
            try:
                self.assertEqual(os.read(fd, len(data)), data)
            finally:
                os.close(fd)
            with self.assertRaisesRegex(FixtureError, "artifact_mismatch"):
                inspect_artifact(artifact, "0" * 64, "host", runtime)
            with self.assertRaisesRegex(FixtureError, "artifact_mismatch"):
                inspect_artifact(artifact, digest, "host", ("changed", "runtime-fingerprint"))
            invalid = b"HTMLsynthetic"
            artifact.write_bytes(invalid)
            with self.assertRaisesRegex(FixtureError, "artifact_mismatch"):
                inspect_artifact(artifact, hashlib.sha256(invalid).hexdigest(), "host", runtime)


if __name__ == "__main__":
    unittest.main()
