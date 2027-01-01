import json
from pathlib import Path
import unittest

from fixture_adapter import Chunk, FixtureError, Result, load_fixture

ROOT = Path(__file__).parent / "fixtures"
MANIFEST = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))


def load():
    return load_fixture(ROOT, MANIFEST["artifact_digest"], MANIFEST["tokenizer_digest"])


class FixtureAdapterTests(unittest.TestCase):
    def test_pulls_one_chunk_at_a_time_and_reports_synthetic_usage(self):
        chunks = list(load().generate(("one two",), 2, 128, 1, lambda: 0, lambda: False))
        self.assertEqual(chunks, [Chunk(0, "fixture"), Chunk(1, "output"), Result("length", 2, 2, 0, 0)])

    def test_cancelled_and_late_streams_do_not_return_a_result(self):
        for setting, code in (("cancelled", "cancelled"), ("now", "deadline")):
            state = {"cancelled": False, "now": 0}
            stream = load().generate(
                ("one two",), 2, 128, 1, lambda: state["now"], lambda: state["cancelled"]
            )
            self.assertEqual(next(stream), Chunk(0, "fixture"))
            state[setting] = 1
            with self.assertRaisesRegex(FixtureError, code):
                next(stream)

    def test_context_limit_includes_reserved_output(self):
        with self.assertRaisesRegex(FixtureError, "context_overflow"):
            list(load().generate(("one two",), 2, 3, 1, lambda: 0, lambda: False))

    def test_artifact_or_tokenizer_mismatch(self):
        for weights, tokenizer in (("0" * 64, MANIFEST["tokenizer_digest"]),
                                   (MANIFEST["artifact_digest"], "0" * 64)):
            with self.assertRaisesRegex(FixtureError, "artifact_mismatch"):
                load_fixture(ROOT, weights, tokenizer)

    def test_artifact_symlink_does_not_open_another_file(self):
        from tempfile import TemporaryDirectory

        with TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "model.json").symlink_to(ROOT / "model.json")
            (root / "tokenizer.json").write_bytes((ROOT / "tokenizer.json").read_bytes())
            with self.assertRaisesRegex(FixtureError, "artifact_mismatch"):
                load_fixture(root, MANIFEST["artifact_digest"], MANIFEST["tokenizer_digest"])
