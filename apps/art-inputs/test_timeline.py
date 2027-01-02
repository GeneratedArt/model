"""Causality, permission, and independent locality tests for the fixture timeline."""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from bootstrap import connect

connect()

from art_inputs import InputError, decode
from bioart import Grant
from fixture_inputs import reading, series
from picker import Picker, built_in
from sensor_movie import FRAME_BYTES, compare
from spectrum_input import spectral_track
from timeline import LocalFixture, RATE, assemble, compile_track, default_recipe, sample_boundaries, track


class TimelineCases(unittest.TestCase):
    def lane(self, data, *, start=0, status="save"):
        picker = Picker("offline-artist")
        grant = Grant("offline-artist", "synthetic-score", data.source.id, 1, 1000,
                      frozenset({"preview", "derive", status}))
        picker.select(data, grant, "synthetic-score", start)
        return picker

    def test_fractional_clock_and_every_layer_replay(self):
        plan = assemble(default_recipe())
        self.assertEqual(plan, assemble(default_recipe()))
        self.assertEqual(sample_boundaries(5), (0, 1601, 3203, 4804, 6406, 8008))
        self.assertEqual(sample_boundaries(90)[-1], 144_144)
        self.assertEqual(len(plan["hues"]), 8)
        self.assertTrue(all(report["stateCounts"]["defined"] + report["stateCounts"]["estimated"]
                            + report["stateCounts"]["clipped"] > 0 for report in plan["reports"]))
        self.assertIn("synthetic-presentation-microseconds", [r["basis"] for r in plan["reports"]])
        self.assertNotIn("analytic-chirp", str(plan))
        self.assertNotIn("arrivedUs", str(plan))

    def test_guard_late_time_scale_gap_and_zero_including_between_samples(self):
        payload = series("fictional", "ratio", [0.2, 0.7, 0, None], times=[0, 1000, 2000, 3000])
        payload["data"][0]["arrivedUs"] = 1  # 0.048 audio samples -> first sample 1.
        payload["data"][1]["arrivedUs"] = 5000  # Old event arrives after the recent zero and gap.
        payload["data"][2]["arrivedUs"] = 2000
        data = decode(payload)
        recipe = track("signal", "chirp-gap", 0, "ratio", [0, 1], hold=20)
        states, _, info = compile_track(recipe, data, self.lane(data), [0, 1, 95, 96, 150, 240], 0)
        self.assertEqual([x["state"] for x in states],
                         ["awaiting", "defined", "defined", "defined", "missing", "missing"])
        self.assertEqual(states[3]["value"], 0)
        self.assertEqual(info["largestAvailabilityLagSamples"], 192)
        recipe["smooth"] = 3
        slow, _, _ = compile_track(recipe, data, self.lane(data), [96, 239, 240], 0)
        self.assertEqual(slow[0]["value"], 200)  # Hold the last available window.
        self.assertIsNone(slow[1]["value"])
        self.assertIsNone(slow[2]["value"])  # Opening to a gap never borrows the previous mean.

    def test_consent_scope_exact_selection_and_unit_refusals(self):
        data = built_in("biosignal", "breathing")
        other = built_in("signal", "short-spectrum")
        picker = self.lane(data)
        recipe = default_recipe()
        first = recipe["tracks"][0]
        with self.assertRaisesRegex(InputError, "export_source_changed"):
            compile_track(first, other, picker, [0], 0)
        with self.assertRaisesRegex(InputError, "performance_unit_mismatch"):
            compile_track(dict(first, unit="m"), data, picker, [0], 0)
        with self.assertRaisesRegex(InputError, "performance_local_grant_required"):
            assemble(recipe, replacement=data)
        with self.assertRaisesRegex(InputError, "purpose_denied|consent_denied"):
            compile_track(first, data, self.lane(data, status="share"), [0], 0)
        picker.forget()
        with self.assertRaisesRegex(InputError, "selection_required"):
            compile_track(first, data, picker, [0], 0)
        grant = Grant("foreign", "synthetic-score", data.source.id, 1, 1000,
                      frozenset({"preview", "derive", "save"}))
        with self.assertRaisesRegex(InputError, "consent_denied"):
            assemble(recipe, replacement=LocalFixture(data, grant))

    def test_smoothing_keeps_stale_values_out_of_later_tiles(self):
        data = decode(series("fictional", "ratio", [0.2, reading(1, "stale"), 0.4, 0.6],
                             spacing_us=1000))
        recipe = track("signal", "chirp-gap", 0, "ratio", [0, 1])
        states, _, _ = compile_track(dict(recipe, smooth=2), data, self.lane(data), [3, 51, 99, 147], 0)
        self.assertEqual([x["value"] for x in states], [200, None, None, 500])
        self.assertEqual(states[1]["state"], "stale")

    def test_two_spectral_adapters_and_nominal_band_time(self):
        short = built_in("signal", "short-spectrum")
        long = built_in("signal", "long-spectrum")
        self.assertGreater(len(short.payload), len(long.payload))
        self.assertEqual(long.payload[0].sample.uncertainty[0] * 2, 4)
        self.assertEqual(short.payload[0].sample.uncertainty[0] * 2, 16)
        self.assertGreater(long.payload[0].arrived_us - long.payload[0].at_us,
                           short.payload[0].arrived_us - short.payload[0].at_us)
        self.assertTrue(any(row.sample.status == "missing" for row in long.payload))
        data = decode(series("unmodulated", "ratio", [0] * 16 + [None] * 16, spacing_us=4000))
        silence, gap = decode(spectral_track(data, 0, 16, 16)).payload
        self.assertEqual(silence.sample.value, (0, 0))
        self.assertIsNone(gap.sample.value)

    def test_independent_comparator_rejects_an_outside_edit(self):
        before = bytes(FRAME_BYTES)
        after = bytearray(before)
        after[0] = 255
        self.assertTrue(compare(before, after, 1, 0)["pass"])
        after[96 * 3] = 255
        result = compare(before, after, 1, 0)
        self.assertFalse(result["pass"])
        self.assertEqual(result["differingRowsOutsideTile"], 1)

    def test_fixture_profile_coverage_and_normalized_locality(self):
        demo = default_recipe()
        before = assemble(demo)
        demo["tracks"][0]["limits"] = [0.2, 0.8]
        after = assemble(demo)
        self.assertNotEqual([r["tiles"][0] for r in before["timeline"]],
                            [r["tiles"][0] for r in after["timeline"]])
        self.assertEqual([r["tiles"][1:] for r in before["timeline"]],
                         [r["tiles"][1:] for r in after["timeline"]])
        for domain, fixture, unit, limits in [
            ("biosignal", "rate", "Hz", [1, 2]),
            ("biosignal", "ecg-shape", "1", [-1, 1]),
            ("biosignal", "eeg-shape", "1", [-1, 1]),
            ("atmospheric", "storm-front", "K", [285, 303]),
            ("earth", "canopy", "ratio", [0, 1]),
            ("earth", "brightness", "ratio", [0, 1]),
        ]:
            with self.subTest(fixture=fixture):
                recipe = default_recipe()
                recipe["tracks"] = [track(domain, fixture, 0, unit, limits)]
                self.assertEqual(assemble(recipe)["clock"]["rate"], RATE)


if __name__ == "__main__":
    unittest.main()
