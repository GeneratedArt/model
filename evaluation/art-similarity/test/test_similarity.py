from dataclasses import replace
import itertools
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from benchmark import evaluate, transformations
from programs import geometry, raster
from similarity import (
    compare,
    describe,
    Descriptor,
    code_fingerprint,
    geometry_fingerprint,
    Reference,
    Refusal,
    screen,
)


class SimilarityTests(unittest.TestCase):
    def setUp(self):
        self.shapes = geometry("branching", 13)
        self.image = raster(self.shapes)
        self.reference = describe(self.image, "x = 4\nprint(x)", self.shapes)

    def test_exact_rotation_crop_and_palette(self):
        for kind, transformed in transformations(self.image):
            with self.subTest(kind=kind):
                matches = compare(
                    self.reference, describe(transformed, None), "output-review"
                )
                self.assertIn("near-perceptual", matches)
                if kind == "exact":
                    self.assertIn("exact-decoded-pixels", matches)
        # Re-encode the same decoded matrix without relying on file byte equality.
        flat = bytes(itertools.chain.from_iterable(self.image))
        decoded = tuple(tuple(flat[i : i + 48]) for i in range(0, len(flat), 48))
        self.assertIn(
            "exact-decoded-pixels",
            compare(self.reference, describe(decoded, None), "dataset-exclusion"),
        )

    def test_structural_normalization_and_geometry(self):
        a = code_fingerprint("def line(value):\n return value * 2\nprint(line(4))")
        b = code_fingerprint("def trace(length):\n return length * 2\nprint(trace(4))")
        self.assertEqual(a, b)
        self.assertNotEqual(
            a,
            code_fingerprint("def trace(length):\n return length + 2\nprint(trace(4))"),
        )
        points = tuple(
            ("line", x2, y2, x1, y1) for _, x1, y1, x2, y2 in reversed(self.shapes)
        )
        self.assertEqual(geometry_fingerprint(points), self.reference.geometry)

    def test_private_expired_and_withdrawn_refs_never_load_or_leak(self):
        opened = []
        allowed = {"original"}
        epoch = 4

        def private():
            self.fail("restricted source was read")

        def permitted():
            opened.append("original")
            return self.reference

        refs = (
            Reference("private-item", "r1", private),
            Reference("expired-item", "r2", private),
            Reference("original", "r3", permitted),
        )

        def auth(ref, rev, _use):
            return ref in allowed and rev == "r3"

        receipt = screen(self.reference, refs, auth, lambda: epoch, "output-review")
        self.assertEqual(receipt["status"], "review-required")
        self.assertEqual(receipt["matches"][0]["reference"], "original")
        self.assertNotIn("private-item", str(receipt))
        self.assertNotIn("expired-item", str(receipt))
        allowed.clear()
        epoch += 1
        self.assertEqual(
            screen(self.reference, refs, auth, lambda: epoch, "output-review")[
                "matches"
            ],
            [],
        )
        self.assertEqual(opened, ["original"])

    def test_late_fingerprint_and_disabled_descriptors(self):
        epoch = 1

        def changed():
            nonlocal epoch
            epoch += 1
            return self.reference

        refs = [Reference("late-item", "r1", changed)]
        self.assertEqual(
            screen(
                self.reference,
                refs,
                lambda *_: True,
                lambda: epoch,
                "dataset-exclusion",
            )["matches"],
            [],
        )
        self.assertEqual(
            screen(
                self.reference, refs, lambda *_: True, lambda: None, "dataset-exclusion"
            )["status"],
            "inconclusive",
        )
        empty = Descriptor("a", (), None, None)
        other = Descriptor("b", (), None, None)
        self.assertEqual(compare(empty, other, "output-review"), ())
        with self.assertRaisesRegex(Refusal, "pixel_bounds"):
            describe(((0,),), None)

    def test_revocation_without_epoch_bump_and_malformed_restored_vectors(self):
        allowed = {"original", "later"}

        def withdraw_during_load():
            allowed.remove("original")
            return self.reference

        blocked = lambda: self.fail("loaded another reference after a lost grant")
        cases = (
            (Reference("original", "r1", withdraw_during_load), lambda identity, *_: identity in allowed),
            (Reference("original", "r1", lambda: replace(self.reference, visual=(((), -1),) * 4)), lambda *_: True),
        )
        for first, authorize in cases:
            result = screen(
                self.reference, (first, Reference("later", "r2", blocked)),
                authorize, lambda: 5, "dataset-exclusion",
            )
            self.assertEqual(result["status"], "inconclusive")
            self.assertEqual(result["matches"], [])
        with self.assertRaisesRegex(Refusal, "invalid_similarity_reference"):
            screen(self.reference, (Reference("https://private.invalid/reference", "r1", blocked),),
                   lambda *_: True, lambda: 1, "output-review")

    def test_frozen_original_comparison_counts(self):
        result = evaluate()
        self.assertEqual(result["families"]["exact"]["matches"], 6)
        self.assertEqual(result["families"]["rotation"]["matches"], 6)
        self.assertEqual(result["families"]["unrelated-family"]["pairs"], 6)
        self.assertEqual(result["qualification"], "review-only")

    def test_late_epoch_change_stops_before_reading_another_private_descriptor(self):
        epoch = 1

        def withdrawn():
            nonlocal epoch
            epoch = 2
            return self.reference

        def must_not_load():
            self.fail("loaded another descriptor from the stale candidate set")

        result = screen(
            self.reference,
            (Reference("one", "r1", withdrawn), Reference("two", "r1", must_not_load)),
            lambda *_: True,
            lambda: epoch,
            "output-review",
        )
        self.assertEqual(result["matches"], [])
        self.assertEqual(result["status"], "inconclusive")


if __name__ == "__main__":
    unittest.main()
