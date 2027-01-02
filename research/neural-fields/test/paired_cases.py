from dataclasses import replace
import unittest

from fields import FieldRefusal, analytic, periodic_fixture
from paired import (
    WORKLOAD, MASK, SCENES, InferenceReceipt, _digest, benchmark, field_errors, growth_errors,
    growth_front, review_inference, shifted,
)


class PairedCases(unittest.TestCase):
    def test_authored_controls_use_independent_targets(self):
        report = benchmark()
        self.assertEqual(report["evidenceClass"], "synthetic")
        self.assertEqual(report["scenes"], SCENES)
        for key in ("field", "growth"):
            self.assertLess(report[key]["analytic"]["metrics"]["loss"], 1e-14)
        self.assertLess(report["field"]["fixedPeriodic"]["paired"]["bootstrap95"][1], -0.15)
        self.assertLess(report["growth"]["fixedGrowth"]["paired"]["bootstrap95"][1], -0.07)
        self.assertEqual(set(report["modelDecisions"].values()), {"insufficient-evidence"})

    def test_held_out_view_and_artist_edit_are_independent_controls(self):
        reference = shifted(analytic)

        def leaks(point, phase, view, shift, _edit):
            return 0.8 * reference(point, phase, view, shift, 0) + 0.2 * view[0]

        evaluated = field_errors(leaks)
        self.assertTrue(all(row["viewLeak"] >= 0.19 and row["edit"] > 0.03 for row in evaluated))
        self.assertTrue(all(row["constant"] for row in field_errors(lambda *_: 0.2)))

    def test_growth_detects_a_forged_bridge_and_invalid_state(self):
        def fused(state, ticks):
            return tuple(value if mask else 0 for value, mask in zip(growth_front(state, ticks), MASK))

        self.assertTrue(all(row["lockedChange"] > 0 for row in growth_errors(fused)))
        with self.assertRaisesRegex(FieldRefusal, "invalid_state_prediction"):
            growth_errors(lambda state, ticks: state[:-1])

    def test_review_binds_the_run_and_rejects_exceeded_budgets(self):
        rows = field_errors(shifted(periodic_fixture))
        receipt = InferenceReceipt("periodic-network", "a" * 64, "b" * 64, WORKLOAD,
                                   "c" * 40, _digest(rows), 20, 200, 30, 240)
        self.assertEqual(review_inference(receipt, rows)["decision"], "insufficient-evidence")
        verified = review_inference(receipt, rows, lambda r, records: r == receipt and records == rows)
        self.assertEqual(verified["decision"], "keep-baseline")
        stale = replace(receipt, workload="stale")
        with self.assertRaisesRegex(FieldRefusal, "unmatched_field_inference"):
            review_inference(stale, rows, lambda *_: True)
        with self.assertRaisesRegex(FieldRefusal, "unmatched_field_observations"):
            review_inference(receipt, [{**rows[0], "loss": 0}, *rows[1:]], lambda *_: True)
        exceeded = review_inference(replace(receipt, peak_bytes=241), rows, lambda *_: True)
        self.assertTrue(exceeded["budgetExceeded"])


if __name__ == "__main__":
    unittest.main()
