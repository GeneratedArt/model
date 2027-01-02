from dataclasses import replace
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from local_models import bounded_bytes, runtime_fingerprint
from benchmark import corpus, evaluate, SCOPE
from retrieval import Candidate, View, FeatureCache, Refusal, search


class RetrievalTests(unittest.TestCase):
    def test_denials_precede_loading(self):
        rows = corpus(7)
        active = View("epoch-1", lambda source: source.id != "denied")
        source = rows[0].source
        changes = (
            {"id": "denied"},
            {"repository_id": 500},
            {"namespace": "foreign"},
            {"revision": "e" * 40},
            {"classification": "private"},
            {"expires": "2026-02-01T00:00:00.000Z"},
            {"purposes": ("display",)},
        )
        for field in changes:
            example = Candidate(
                replace(source, **field), lambda: self.fail("restricted source loaded")
            )
            result = search("axis", [rows[1], example], SCOPE, lambda: active)
            self.assertEqual(result["hits"], [])
        with self.assertRaisesRegex(Refusal, "authority_unavailable"):
            search("axis", rows, SCOPE, lambda: View(None, lambda _: True))

    def test_permission_change_during_rerank_and_unqualified_dense(self):
        rows = corpus(12)
        epoch = "old"

        def score(query, body):
            nonlocal epoch
            epoch = "withdrawn"
            return 1

        with self.assertRaisesRegex(Refusal, "permissions_changed"):
            search(
                "axis",
                rows,
                SCOPE,
                lambda: View(epoch, lambda _: True),
                mode="rerank-10",
                rerank=score,
            )
        with self.assertRaisesRegex(Refusal, "local_semantic_unavailable"):
            search(
                "axis", rows, SCOPE, lambda: View("same", lambda _: True), mode="dense"
            )
        hit = search(
            "axis",
            rows,
            SCOPE,
            lambda: View("same", lambda _: True),
            mode="fusion",
            local=lambda _: (),
        )
        self.assertEqual(hit["hits"][0]["id"], "truth-0")

    def test_strict_worker_refuses_to_substitute_lexical_results(self):
        rows = corpus(7)
        state = lambda: View("same", lambda _: True)
        with self.assertRaisesRegex(Refusal, "local_semantic_unavailable"):
            search("axis", rows, SCOPE, state, mode="fusion", local=lambda _: (), require_local=True)
        with self.assertRaisesRegex(Refusal, "invalid_local_rank"):
            search("axis", rows, SCOPE, state, mode="rerank-10",
                   local=lambda _: [1.0, 0.0], rerank=lambda *_: float("nan"), require_local=True)

    def test_package_identity_and_worker_without_isolation(self):
        with tempfile.TemporaryDirectory() as working:
            root = Path(working)
            artifact = root / "dummy"
            artifact.write_bytes(b"fixture")
            initial = runtime_fingerprint(root)
            artifact.write_bytes(b"changed")
            self.assertNotEqual(initial, runtime_fingerprint(root))
            with self.assertRaisesRegex(ValueError, "artifact_identity_mismatch"):
                bounded_bytes(artifact, 64, "0" * 64)
            (root / "link").symlink_to(artifact)
            with self.assertRaisesRegex(ValueError, "symbolic_package_path"):
                runtime_fingerprint(root)

        worker = Path(__file__).with_name("worker.py")
        run = subprocess.run(
            [sys.executable, "-I", "-S", "-B", str(worker), "--local-onnx"],
            input="{}", env={}, capture_output=True, text=True, timeout=5,
        )
        self.assertEqual(run.returncode, 2)
        self.assertEqual(run.stdout.strip(), '{"error":"retrieval_request_refused"}')

    def test_candidate_revocation_stops_later_loader_and_embedding(self):
        rows = corpus(7)
        epoch = "old"

        def withdraw():
            nonlocal epoch
            epoch = "new"
            return rows[0].load()

        with self.assertRaisesRegex(Refusal, "permissions_changed"):
            search(
                "axis",
                [
                    Candidate(rows[0].source, withdraw),
                    Candidate(
                        rows[1].source, lambda: self.fail("loaded after withdrawal")
                    ),
                ],
                SCOPE,
                lambda: View(epoch, lambda _: True),
                mode="fusion",
                local=lambda _: self.fail("encoded after withdrawal"),
            )

    def test_citation_readback_and_corrupt_bytes(self):
        rows = corpus(10)
        state = lambda: View("scope", lambda _: True)
        result = search("camera", rows, SCOPE, state)
        item = result["hits"][0]
        self.assertEqual(item["digest"], rows[3].source.digest)
        self.assertEqual(item["revision"], SCOPE.revision)
        self.assertEqual(item["blob"], rows[3].source.blob)
        with self.assertRaisesRegex(Refusal, "inconsistent_source_bytes"):
            search(
                "camera", [Candidate(rows[3].source, lambda: "forged")], SCOPE, state
            )

    def test_versioned_overlay_is_reconciled_without_readmitting_stale_features(self):
        with tempfile.TemporaryDirectory() as working:
            file = Path(working) / "features.json"
            cache = FeatureCache(file)
            cache.replace(
                ["repository", "revision", "epoch-one"], {"one": [1, 2], "two": [2, 1]}
            )
            self.assertEqual(
                cache.read(["repository", "revision", "epoch-one"], {"one"}),
                {"one": [1, 2]},
            )
            self.assertNotIn('"two"', file.read_text())
            self.assertEqual(
                cache.read(["repository", "revision", "epoch-two"], {"one"}), {}
            )
            self.assertFalse(file.exists())

    def test_compares_independent_sqlite_and_fixture_ablation(self):
        result = evaluate(100)
        self.assertEqual(result["queries"], 12)
        self.assertEqual(result["learnedRuntime"], "unavailable")
        self.assertGreaterEqual(result["variants"]["lexical"]["recallAt5"], 0.5)
        self.assertGreaterEqual(result["variants"]["sqlite-fts5"]["recallAt5"], 0.5)
        self.assertEqual(result["variants"]["fusion"]["recallAt5"], 1.0)


if __name__ == "__main__":
    unittest.main()
