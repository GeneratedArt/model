import math
import unittest

from fields import (CANDIDATES, FieldRefusal, FieldSpec, analytic, decision, diffuse,
                    evaluate, periodic_fixture, rgb_fixture, sample)


class FieldCases(unittest.TestCase):
    def setUp(self):
        self.spec = FieldSpec(3, True, "density", ((-1, 1), (-1, 1), (-1, 1), (0, 1)), 650, 65536)

    def test_artificial_network_is_reported_by_split(self):
        result = evaluate(self.spec, periodic_fixture)
        self.assertEqual(result["evidenceClass"], "synthetic")
        self.assertNotEqual(result["errors"]["interpolated"], result["errors"]["unseen"])
        self.assertIn("masked_patch", result["errors"])
        self.assertTrue(result["replay"])
        self.assertIsNone(result["measured_views"])

    def test_analytic_and_constant_controls_remain_separate(self):
        self.assertEqual(evaluate(self.spec, analytic)["errors"], {"interpolated": 0, "unseen": 0, "masked_patch": 0})
        self.assertTrue(evaluate(self.spec, lambda p, t: 0.5)["constant_output"])
        with self.assertRaisesRegex(FieldRefusal, "nonfinite"):
            sample(self.spec, (0, 0, 0, 0), lambda p, t: math.nan)

    def test_time_is_not_a_fourth_spatial_axis(self):
        four = FieldSpec(4, False, "density", ((-1, 1),)*4, 650, 65536)
        self.assertNotEqual(sample(four, (0.1, 0, 0, 0.3), analytic), sample(self.spec, (0.1, 0, 0, 0.3), analytic))
        colour = FieldSpec(3, False, "colour", ((-1, 1),)*3, 32, 4096)
        self.assertEqual(len(sample(colour, (0, 0, 0), rgb_fixture)), 3)
        with self.assertRaisesRegex(FieldRefusal, "coordinate_role"):
            sample(four, (0, 0, 0), analytic)

    def test_mask_does_not_join_disconnected_patches(self):
        state = (1, 0, 0, 1, 0, 0)
        mask = (True, False, True, True, False, True)
        self.assertEqual(diffuse(state, 3, 2, 6, mask), state)
        with self.assertRaisesRegex(FieldRefusal, "disconnected"):
            diffuse(state, 3, 2, 6, mask[:-1])

    def test_review_hardware_and_explicit_margin_gate(self):
        for method in CANDIDATES:
            self.assertEqual(decision(method, artifact_review=False, hardware=True, independent=True, gain=1), "insufficient-evidence")
            self.assertEqual(decision(method, artifact_review=True, hardware=False, independent=True, gain=1), "insufficient-evidence")
            self.assertEqual(decision(method, artifact_review=True, hardware=True, independent=True, gain=0.1), "keep-baseline")
            self.assertEqual(decision(method, artifact_review=True, hardware=True, independent=True, gain=0.16), "request-reviewed-experiment")


if __name__ == "__main__":
    unittest.main(verbosity=2)
