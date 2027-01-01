from dataclasses import replace
import json
import unittest

from experiment import compare
from recipes import Brief, ENGINES, Refused, Registry, StudioRelease, propose

DIGEST = "sha256:" + "a" * 64
RELEASE = StudioRelease("synthetic-studio", 1, "fixture-owner", DIGEST, DIGEST, "MIT", "LicenseRef-Fixture",
                        DIGEST, frozenset({"evaluate"}), frozenset(ENGINES))


class Tests(unittest.TestCase):
    def setUp(self):
        self.registry = Registry()
        self.pointer = self.registry.register(RELEASE)

    def brief(self, engine="p5"):
        return Brief(RELEASE.system, self.pointer, engine, ENGINES[engine], 17, "lagoon",
                     12, 96, 96, 1000, "evaluate", DIGEST)

    def test_predeclared_matrix(self):
        for engine in ENGINES:
            for seed in range(8):
                with self.subTest(engine=engine, seed=seed):
                    request = replace(self.brief(engine), seed=seed)
                    reference = propose(self.registry, request, lambda _: True)
                    guided = propose(self.registry, request, lambda _: True, lambda _: {"structure": "fold"})
                    self.assertEqual(reference["seed"], guided["seed"])
                    self.assertEqual(reference["release_digest"], self.pointer)
                    self.assertEqual(reference["parameters"], guided["parameters"])
                    self.assertEqual(guided["artist_review"], "pending")
                    self.assertIsNone(reference["manifest_digest"])

    def test_revocation_scope_and_invalid_proposal_fail_closed(self):
        for request in [
            replace(self.brief(), release=DIGEST),
            replace(self.brief(), assets=(DIGEST,)),
            replace(self.brief(), purpose="train"),
            replace(self.brief(), engine_version="obsolete"),
            replace(self.brief(), density=999),
        ]:
            with self.assertRaises(Refused):
                propose(self.registry, request, lambda _: True, lambda _: self.fail("proposal called"))
        with self.assertRaisesRegex(Refused, "invalid_proposal"):
            propose(self.registry, self.brief(), lambda _: True, lambda _: {"structure": "flow", "seed": 91})
        self.registry.withdraw(self.pointer)
        with self.assertRaisesRegex(Refused, "release_withdrawn"):
            propose(self.registry, self.brief(), lambda _: True)

    def test_pinned_release_survives_new_registration(self):
        with self.assertRaisesRegex(Refused, "broken_release_lineage"):
            self.registry.register(replace(RELEASE, revision=2))
        newest = self.registry.register(replace(RELEASE, revision=2, supersedes=self.pointer))
        self.assertNotEqual(newest, self.pointer)
        self.assertEqual(propose(self.registry, self.brief(), lambda _: True)["release_digest"], self.pointer)
        with self.assertRaisesRegex(Refused, "rights_denied"):
            propose(self.registry, self.brief(), lambda _: False)

    def test_snapshot_retains_old_release_and_revocation(self):
        newer = self.registry.register(replace(RELEASE, revision=2, supersedes=self.pointer))
        earlier = propose(self.registry, self.brief(), lambda _: True)
        self.registry.withdraw(newer)
        snapshot, digest = self.registry.snapshot()
        restored = Registry.restore(json.loads(json.dumps(snapshot)), digest)
        self.assertEqual(restored.snapshot(), (snapshot, digest))
        self.assertEqual(propose(restored, self.brief(), lambda _: True), earlier)
        with self.assertRaisesRegex(Refused, "release_withdrawn"):
            propose(restored, replace(self.brief(), release=newer), lambda _: True)
        with self.assertRaisesRegex(Refused, "registry_snapshot_differs"):
            Registry.restore({**snapshot, "withdrawn": []}, digest)
        with self.assertRaisesRegex(Refused, "invalid_registry_snapshot"):
            Registry.restore({**snapshot, "version": 0}, digest)

    def test_fixture_comparison_keeps_all_initial_failures(self):
        report = compare()
        self.assertEqual(report, compare())
        self.assertEqual(report["unauthorized_proposal_calls"], 0)
        self.assertEqual(report["artist_review"], "pending")
        for name, result in report["methods"].items():
            self.assertEqual(result["attempts"], 32)
            self.assertEqual(result["semantic_violations"], 0)
            self.assertEqual(result["valid_first"] + result["repaired"], 32)
            self.assertEqual(result["repaired"], 12 if name == "unconstrained_fixture" else 0)
