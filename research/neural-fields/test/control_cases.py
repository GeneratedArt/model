import math
import unittest

from controls import Review, assess_inference, audit, evaluate_controls, spatial_edit
from fields import FieldRefusal, analytic


class ControlChecks(unittest.TestCase):
    def test_reference_view_invariance_and_edit_gates(self):
        report = evaluate_controls()
        self.assertLess(report["analytic"]["editDeltaMae"], 1e-14)
        self.assertEqual(report["analytic"]["viewLeakMax"], 0)
        self.assertGreater(report["fixedPeriodic"]["anchorMae"], 0.1)
        self.assertTrue(report["state"]["maskUnchanged"])
        self.assertTrue(report["state"]["unrelatedComponentUnchanged"])
        self.assertTrue(report["state"]["editObserved"])

    def test_antagonistic_candidates(self):
        reference = spatial_edit(analytic)

        def leaks(point, time, view, offset):
            return 0.7 * reference(point, time, view, offset) + 0.3 * view[0]

        def ignores_edit(point, time, view, _offset):
            return reference(point, time, view, 0)

        def aliases(point, _time, _view, _offset):
            return 0.5 + 0.5 * math.sin(75 * point[0])

        self.assertGreater(audit(leaks)["viewLeakMax"], 0.29)
        self.assertGreater(audit(ignores_edit)["editDeltaMae"], 0.08)
        self.assertGreater(audit(aliases)["aliasProbeMax"], 0.5)
        self.assertTrue(audit(lambda *_: 0.5)["constantOutput"])
        with self.assertRaisesRegex(FieldRefusal, "nonfinite_field_output"):
            audit(lambda *_: math.nan)

    def test_rights_runtime_and_evidence_are_distinct(self):
        candidate = assess_inference(Review("dynamic-field"))
        self.assertEqual(candidate["validation"], "blocked")
        self.assertEqual(len(candidate["missing"]), 5)
        declared = assess_inference(
            Review(
                "periodic-network", "sha256:" + "a" * 64, "local-cpu", True, 512, True
            )
        )
        self.assertEqual(declared["validation"], "ready-for-separate-review")
        self.assertEqual(declared["decision"], "insufficient-evidence")
        self.assertEqual(declared["adapterExecution"], "unmeasured")


if __name__ == "__main__":
    unittest.main()
