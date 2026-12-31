"""Numerical, geometry and optional decoded-native checks."""

import math
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

from numerical import decode, inspect, spectral
from studio import movie_frame, svg
from waves import (
    Clock,
    Refusal,
    Study,
    adaptive,
    contrast_report,
    grating,
    harmonograph,
    lissajous,
    nodal_segments,
    standing,
)


class WaveMath(unittest.TestCase):
    def setUp(self):
        self.clock = Clock(48000, 30000, 1001)
        self.study = Study(self.clock, 2, 3, 4, 125, 985, 96000, 12000)

    def test_exact_common_period_and_adaptive_sampling(self):
        p = 0.125
        a, b = lissajous(0, 2, 3, p), lissajous(1, 2, 3, p)
        self.assertAlmostEqual(math.dist(a, b), 0, places=13)
        self.assertGreater(math.dist(a, lissajous(0.5, 2, 3, p)), 1.0)
        coarse = adaptive(lambda t: lissajous(t, 2, 3, p), 1, 3, 0.005)
        fine = adaptive(lambda t: lissajous(t, 2, 3, p), 1, 3, 0.0005)
        self.assertGreater(len(fine), len(coarse))
        self.assertAlmostEqual(math.dist(fine[0], fine[-1]), 0, places=13)
        self.assertLess(math.hypot(*harmonograph(1, 2, 3, p, 24)), 1e-8)
        with self.assertRaises(Refusal):
            adaptive(lambda _: (0, 0), 12, 25)

    def test_mode_symmetry_nodes_and_blank_refusal(self):
        for x, y in [(0.23, 0.12), (0.75, 0.72), (0.42, 0.54)]:
            v = standing(2, 3, x, y)
            self.assertAlmostEqual(v, -standing(2, 3, 1 - x, y))
            self.assertAlmostEqual(v, standing(2, 3, x, 1 - y))
        self.assertAlmostEqual(standing(2, 3, 0.5, 0.75), 0)
        nodes = nodal_segments(lambda x, y: standing(2, 3, x, y))
        self.assertGreater(len(nodes), 100)
        self.assertTrue(
            any(all(abs(x - 0.5) < 0.001 for x, _ in segment) for segment in nodes)
        )
        with self.assertRaisesRegex(Refusal, "blank_nodal_field"):
            nodal_segments(lambda x, y: standing(2, 3, x, y) - standing(2, 3, x, y))

    def test_gratings_prefilter_and_cancellation(self):
        a, b = 0.24, 0.39
        native, alias = grating(a, b, 1, 1, 0, 1 / 160, 1 / 160)
        opposite, _ = grating(a, b, 1, 1, 0.5, 1 / 160, 1 / 160)
        self.assertFalse(alias)
        self.assertAlmostEqual(native + opposite, 0, places=12)
        coarse, alias = grating(0, 0, 32, 0, 0, 1 / 32, 1 / 24)
        self.assertTrue(alias)
        self.assertAlmostEqual(coarse, 0, places=12)
        self.assertEqual(
            contrast_report([0.0, 1.0] * 10, self.clock)["status"], "review-required"
        )
        self.assertGreater(
            contrast_report([0.0, 1.0] * 10, self.clock)[
                "highContrastChangesInOneSecond"
            ],
            3,
        )

    def test_clock_long_drift_and_continuous_ramp(self):
        self.assertEqual(self.clock.sample(107892), 172799827)
        self.assertEqual(self.clock.frames_for(192000), 120)
        offsets = (-1, 0, 1, 6000, 11999, 12000, 12001)
        for offset in offsets:
            n = self.study.cue + offset
            expectation = (
                3 * n
                + sum(
                    min(k / self.study.ramp, 1.0)
                    for k in range(max(0, n - self.study.cue))
                )
            ) / 48000 + 0.125
            self.assertAlmostEqual(self.study.phase(n)[1], expectation, places=12)
        at = 96000
        expected_step = 3 / 48000
        self.assertAlmostEqual(
            self.study.phase(at + 1)[1] - self.study.phase(at)[1],
            expected_step,
            places=14,
        )
        self.assertEqual(Clock(44100, 25, 1).sample(250), 441000)

    def test_near_unison_beat_envelope(self):
        a, b = 262, 263
        peak = max(
            abs(math.sin(math.tau * a * t) + math.sin(math.tau * b * t))
            for t in (i / 20_000 for i in range(120))
        )
        cancel = max(
            abs(math.sin(math.tau * a * t) + math.sin(math.tau * b * t))
            for t in (0.5 + i / 20_000 for i in range(120))
        )
        self.assertGreater(peak, 1.98)
        self.assertLess(cancel, 0.05)

    def test_independent_spectral_reference_and_picture(self):
        rate = 44100
        values = [
            round(32767 * 0.5 * math.sin(math.tau * 400 * n / rate))
            for n in range(rate // 10)
        ]
        self.assertAlmostEqual(spectral(values, 400, rate), 0.5, places=5)
        self.assertLess(spectral(values, 430, rate), 1e-5)
        art = svg(self.study, "warm")
        self.assertIn("Chladni-inspired model", art)
        self.assertIn('viewBox="0 0 840 460"', art)
        image, level = movie_frame(self.study, 96000, 192000, 1)
        self.assertEqual(len(image), 400 * 240 * 3)
        self.assertTrue(0.05 < level < 0.8)
        later, _ = movie_frame(self.study, 144000, 192000, 1)
        self.assertNotEqual(image, later)


@unittest.skipUnless(
    os.environ.get("GART_AUDIO_ENGINE"), "opt-in compiled Rust fixture"
)
class NativeMeasurement(unittest.TestCase):
    def test_decoded_original_pcm_and_verified_cue_at_both_rates(self):
        engine = os.environ["GART_AUDIO_ENGINE"]
        with tempfile.TemporaryDirectory() as root:
            for rate in (44100, 48000):
                at = Path(root) / f"case-{rate}.wav"
                subprocess.run(
                    [
                        engine,
                        str(at),
                        str(rate),
                        "509",
                        "2",
                        "3",
                        "4",
                        "125",
                        "985",
                        "synthesize",
                    ],
                    check=True,
                    timeout=10,
                    capture_output=True,
                )
                evidence = inspect(at)
                self.assertEqual(evidence["frames"], 4 * rate)
                self.assertEqual(evidence["endpoints"], [[0, 0], [0, 0]])
                self.assertEqual(evidence["pcmClippingCount"], [0, 0])
                self.assertTrue(all(0.09 < p < 0.8 for p in evidence["peak"]))
                self.assertTrue(all(abs(p) < 1e-4 for p in evidence["dcMean"]))
                _, channels, _, pcm = decode(at)
                l, r = (pcm[i::channels] for i in range(2))
                self.assertGreater(spectral(l[rate // 2 : rate], 264, rate), 0.14)
                self.assertGreater(spectral(r[rate // 2 : rate], 396, rate), 0.14)
                self.assertGreater(
                    spectral(r[3 * rate : 3 * rate + rate // 2], 528, rate), 0.12
                )
                self.assertLess(
                    spectral(r[3 * rate : 3 * rate + rate // 2], 396, rate), 0.012
                )

    def test_muted_wav_and_independent_digest(self):
        with tempfile.TemporaryDirectory() as root:
            at = Path(root) / "muted.wav"
            subprocess.run(
                [
                    os.environ["GART_AUDIO_ENGINE"],
                    str(at),
                    "48000",
                    "127",
                    "2",
                    "3",
                    "4",
                    "125",
                    "985",
                    "mute",
                ],
                check=True,
                timeout=10,
                capture_output=True,
            )
            result = inspect(at)
            self.assertEqual(result["peak"], [0, 0])
            self.assertEqual(result["dcMean"], [0, 0])
            self.assertEqual(len(result["sha256"]), 64)


if __name__ == "__main__":
    unittest.main(verbosity=2)
