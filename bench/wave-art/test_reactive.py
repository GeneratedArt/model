"""Independent features, repeat timing, and editable control checks."""

from fractions import Fraction
import math
import unittest

from inspect_media import verify_audio_clock
from reactive_studio import PROBES, Controls, analyze, at_sample, make_graph
from waves import Clock, Refusal


class Reactive(unittest.TestCase):
    def test_graph_maps_same_positions_independently_of_display(self):
        plan = Controls()
        graph, cues = make_graph(48000, plan)
        other, _ = make_graph(48000, Controls(x=3))
        self.assertNotEqual(graph, other)
        self.assertEqual(graph, make_graph(48000, plan)[0])
        self.assertNotIn("movie", graph)
        for cue in cues:
            t = cue["sample"] / 48_000
            expected = 74 * math.sin(math.tau * 2 * t)
            self.assertAlmostEqual(expected, cue["azimuth"], places=5)
        with self.assertRaisesRegex(Refusal, "study_control_range"):
            Controls(x=99)

    def test_causal_window_and_independent_band_fixture(self):
        rate = 48000
        start = 4150
        data = [
            0
            if i < start
            else round(12000 * math.sin(math.tau * PROBES[1] * (i - start) / rate))
            for i in range(12_000)
        ]
        result = analyze(data, rate, 1)
        self.assertEqual(at_sample(result, start - 1)["envelope"], 0)
        mature = at_sample(result, 8400)
        self.assertGreater(mature["bands"][1], 0.35)
        self.assertLess(max(mature["bands"][0], mature["bands"][2]), 0.02)
        self.assertLessEqual(mature["sample"], 8400)
        self.assertEqual(at_sample(result, 8402), mature)
        for fps in ((24, 1), (30000, 1001)):
            clock = Clock(rate, *fps)
            observed = [
                at_sample(result, clock.sample(i))
                for i in range(clock.frames_for(12000))
            ]
            self.assertTrue(
                all(b["sample"] >= a["sample"] for a, b in zip(observed, observed[1:]))
            )
        with self.assertRaisesRegex(Refusal, "feature_budget"):
            analyze(data, 8000, 1)

    def test_decoded_audio_packet_clock_rejects_offset_and_gap(self):
        time_base = Fraction(1, 48000)
        good = [{"pts": 0, "duration": 100}, {"pts": 100, "duration": 40}]
        self.assertEqual(verify_audio_clock(good, time_base, 48000, 140), 2)
        for bad in (
            [{"pts": 1, "duration": 100}, good[1]],
            [good[0], {"pts": 101, "duration": 40}],
        ):
            with self.assertRaisesRegex(Refusal, "movie_audio_timestamps"):
                verify_audio_clock(bad, time_base, 48000, 140)


if __name__ == "__main__":
    unittest.main()
