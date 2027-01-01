"""Independent exact Hadamard, destructive interference, and sampling checks."""

import cmath
from dataclasses import replace
from fractions import Fraction
import math
import unittest

from walk import Walk, classical, evolve, measure, observation


def exact_hadamard(steps):
    # Integer path amplitudes before the common denominator sqrt(2)**step.
    state = {0: (1, 0)}
    yield {0: Fraction(1)}
    for step in range(1, steps + 1):
        state = {
            p: (
                sum(state.get(p + 1, (0, 0))),
                state.get(p - 1, (0, 0))[0] - state.get(p - 1, (0, 0))[1],
            )
            for p in range(-step, step + 1, 2)
        }
        yield {p: Fraction(a * a + b * b, 2**step) for p, (a, b) in state.items()}


class WalkChecks(unittest.TestCase):
    def test_exact_short_paths_and_interference(self):
        plan = Walk(4, 4)
        references = tuple(exact_hadamard(4))
        self.assertEqual(
            list(references[-1].values()),
            list(map(Fraction, ("1/16", "5/8", "1/8", "1/8", "1/16"))),
        )
        for state, target in zip(evolve(plan), references, strict=True):
            for i, amplitude in enumerate(state):
                self.assertAlmostEqual(
                    observation(amplitude)[0], float(target.get(i - 4, 0)), places=14
                )
        # Interference cancels coherent paths at the centre relative to measuring every step.
        ordinary = tuple(classical(plan))[-1]
        self.assertAlmostEqual(ordinary[4], 3 / 8)
        self.assertLess(float(references[-1][0]), ordinary[4])

    def test_norm_causal_support_and_global_phase(self):
        plan = Walk(128, 128, initial=(0.6 + 0j, 0.8j), coin_phase=0.23)
        shifted = replace(
            plan, initial=tuple(cmath.rect(1, 0.89) * a for a in plan.initial)
        )
        for step, (a, b) in enumerate(zip(evolve(plan), evolve(shifted), strict=True)):
            values = [observation(x)[0] for x in a]
            self.assertAlmostEqual(math.fsum(values), 1, places=12)
            for i, (p, q) in enumerate(zip(values, b, strict=True)):
                self.assertAlmostEqual(p, observation(q)[0], places=13)
                if abs(i - 128) > step or (step - i + 128) % 2:
                    self.assertEqual(p, 0)

    def test_phase_and_final_shots(self):
        self.assertEqual(observation((0j, 0j)), (0, None))
        self.assertEqual(observation((1j, 0j)), (1, None))
        self.assertAlmostEqual(
            observation((1 / math.sqrt(2), 1j / math.sqrt(2)))[1], math.pi / 2
        )
        state = tuple(evolve(Walk(1, 1)))[-1]
        results = measure(state, 4096, 9)
        self.assertEqual(results, measure(state, 4096, 9))
        self.assertEqual(sum(results["counts"]), 4096)
        self.assertEqual(results["counts"][1], 0)
        self.assertGreater(results["marginalWilson95"][1][1], 0)
        self.assertLess(abs(results["counts"][0] / 4096 - 0.5), 0.035)

    def test_invalid_coins_and_boundaries(self):
        with self.assertRaisesRegex(ValueError, "nonunitary_coin"):
            tuple(evolve(Walk(2, 2), matrix=((1, 0), (1, 0))))
        with self.assertRaisesRegex(ValueError, "walk_lattice_budget"):
            tuple(evolve(Walk(105, 104)))
        with self.assertRaisesRegex(ValueError, "invalid_initial_state"):
            list(evolve(Walk(1, 1, initial=(1, 1))))
        moved = tuple(evolve(Walk(3, 3, coin_angle=0)))[-1]
        self.assertEqual(observation(moved[0]), (1, None))
        self.assertEqual(observation(moved[-1]), (0, None))


if __name__ == "__main__":
    unittest.main()
