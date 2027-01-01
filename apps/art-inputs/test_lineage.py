"""Numerical, end-to-end and negative controls for bounded local data edits."""

import copy
import io
import json
from pathlib import Path
import tempfile
import unittest
import wave
from xml.etree import ElementTree

from bootstrap import connect
connect()

from art_inputs import InputError, decode
from art_mapping import Point, change_spans
from file_adapters import read_geojson, read_table
from fixture_inputs import series, source
from gallery import artwork, radial_recurrence, spectral_frames, spectrogram
from picker import built_in, demo_graph, load_local
from qualify import measurement, ppm_bytes
from signal_views import interpolate_regular, spectral_cues, stft, stft_batches
from sonify import RATE, write_cues
from split_locality import activity, render
from bioart import split_features


def table():
    return {
        "version": 1,
        "rights": "fixture-export",
        "columns": [{"name": "left", "unit": "percent"}, {"name": "right", "unit": "ratio"}],
        "rows": [
            {"id": "redacted-third", "status": "missing", "values": None, "uncertainties": None},
            {"id": "redacted-first", "status": "value", "values": {"left": 24, "right": 0.6}, "uncertainties": {"left": 2, "right": 0.1}},
            {"id": "redacted-second", "status": "value", "values": {"left": 30, "right": 0.4}, "uncertainties": {"left": 2, "right": 0.1}},
        ],
    }


def geo():
    doc = {"type": "FeatureCollection", "features": [], "reference": [5, 12], "unit": "ratio", "rights": "fixture-export"}
    for index, dx in enumerate([0.0, 0.011, -0.009]):
        doc["features"].append({
            "type": "Feature", "id": f"private-{index}",
            "geometry": {"type": "Point", "coordinates": [5 + dx, 12 + dx]},
            "properties": {"status": "value", "value": index / 3, "uncertainty": 0.1},
        })
    return doc


def payload(doc):
    return json.dumps(doc).encode()


def marks(svg):
    return {
        int(node.attrib["data-cue-index"]): node.attrib
        for node in ElementTree.fromstring(svg).iter()
        if "data-cue-index" in node.attrib
    }


class LineageCases(unittest.TestCase):
    def test_table_quality_binding_edit_and_revocable_replay(self):
        from test_studies import make_picker

        raw = table()
        graph = demo_graph()
        bindings = {"mark-height": 0, "fixed-hue": 0, "resonance": 1}
        reversed_raw = copy.deepcopy(raw)
        reversed_raw["rows"].reverse()
        self.assertEqual(read_table(payload(raw)), read_table(payload(reversed_raw)))
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            (path / "local.table").write_bytes(payload(raw))
            ds = load_local(path, "local.table", approved_synthetic=True)
        picked = make_picker(ds)
        legend, baseline = picked.preview(0, graph, 0, bindings=bindings)
        self.assertEqual(picked.inspect(0)["quality"], {"count": 3, "states": {"missing": 1, "value": 2}})
        self.assertEqual(legend[0]["source"], {"channel": 1, "unit": "ratio"})
        self.assertNotIn("redacted-", json.dumps(legend))
        self.assertAlmostEqual(baseline["mark-height"][0].uncertainty, 0.02)

        picked.start_replay(0, graph=graph, bindings=bindings)
        self.assertEqual(picked.replay_next(1, 0)["mark-height"], baseline["mark-height"][:1])
        self.assertEqual(picked.replay_next(3, 0)["mark-height"], baseline["mark-height"][1:])
        self.assertEqual(picked.replay_next(1, 0)["mark-height"], ())
        picked.stop()
        with self.assertRaisesRegex(InputError, "replay_not_started"):
            picked.replay_next(1, 0)
        picked.start_replay(0, graph=graph, bindings=bindings)
        with self.assertRaisesRegex(InputError, "consent_denied"):
            picked.replay_next(1, 2000)
        picked.forget()
        with self.assertRaisesRegex(InputError, "selection_required"):
            picked.replay_next(1, 0)

        for column, control in [("left", "mark-height"), ("right", "resonance")]:
            changed = copy.deepcopy(raw)
            changed["rows"][2]["values"][column] *= 2
            updated = make_picker(read_table(payload(changed))).preview(0, graph, 0, bindings=bindings)[1]
            self.assertEqual(change_spans(baseline, updated), {
                name: ((1, (1,)),) if name == control else () for name in bindings
            })
        repeated = copy.deepcopy(raw)
        repeated["rows"].append(repeated["rows"][0])
        with self.assertRaisesRegex(InputError, "duplicate_identity"):
            read_table(payload(repeated))

    def test_projection_has_fixed_locality_and_refuses_unsafe_shape(self):
        from test_studies import make_picker

        raw = geo()
        graph = demo_graph()
        before_ds = read_geojson(payload(raw))
        self.assertGreater(before_ds.payload[1][1][0], 1100)
        self.assertGreater(before_ds.payload[1][1][1], 1200)
        self.assertEqual(before_ds.payload[1][1][2], 0)
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "fields.geojson").write_bytes(payload(raw))
            self.assertEqual(load_local(root, "fields.geojson", approved_synthetic=True), before_ds)
            with self.assertRaisesRegex(InputError, "source_permission_required"):
                load_local(root, "fields.geojson", approved_synthetic=False)
            (root / "link.geojson").symlink_to(root / "fields.geojson")
            with self.assertRaisesRegex(InputError, "local_read_refused"):
                load_local(root, "link.geojson", approved_synthetic=True)
        before = make_picker(before_ds).preview(0, graph, 0)[1]
        raw["features"][1]["properties"]["value"] = 0.88
        after_ds = read_geojson(payload(raw))
        after = make_picker(after_ds).preview(0, graph, 0)[1]
        before_svg = artwork(before_ds, before["mark-height"])
        after_svg = artwork(after_ds, after["mark-height"])
        self.assertNotIn("private-", after_svg)
        self.assertEqual([i for i in marks(before_svg) if marks(before_svg)[i] != marks(after_svg)[i]], [1])
        self.assertEqual(after["mark-height"][1].influence, (1,))
        raw["features"][0]["geometry"]["coordinates"] = [5.1, 12.1]
        with self.assertRaisesRegex(InputError, "geojson_local_extent"):
            read_geojson(payload(raw))
        raw["features"][0]["geometry"]["type"] = "Polygon"
        with self.assertRaisesRegex(InputError, "geojson_point_required"):
            read_geojson(payload(raw))
        with self.assertRaisesRegex(InputError, "input_byte_limit"):
            read_geojson(b" " * 1_048_577)

    def test_category_mapping_is_explicit_and_never_uses_label_order(self):
        from test_studies import make_picker

        graph = demo_graph()
        data = decode(source("categories", "synthetic-symbols", "1", ["low", "high", "low"]))
        picked = make_picker(data)
        codebook = {"high": 0.85, "low": 0.16}
        bindings = {control.key: codebook for control in graph}
        legend, controls = picked.preview(0, graph, 0, bindings=bindings)
        self.assertEqual(tuple(p.value for p in controls["mark-height"]), (0.16, 0.85, 0.16))
        self.assertEqual(legend[0]["source"], {"basis": "declared-category-codebook"})
        with self.assertRaisesRegex(InputError, "unmapped_category"):
            picked.preview(0, graph, 0, bindings={key: {"low": 0.1} for key in bindings})

    def test_dense_resampling_preserves_gaps_support_and_circular_ambiguity(self):
        values = [0.0, 2.0, None, 6.0]
        times = [2, 6, 12, 20]
        traced = tuple(interpolate_regular(values, [0.1, 0.3, None, 0.5], times, 0, 2, 12, max_gap_us=4))
        self.assertEqual(traced[2].support, (0, 1))
        self.assertEqual(traced[2].value, 1)
        self.assertAlmostEqual(traced[2].uncertainty, 0.2)
        self.assertEqual(traced[0].status, "outside-valid-region")
        self.assertEqual(traced[1].value, 0)
        self.assertIsNone(traced[4].value)
        midpoint = tuple(interpolate_regular([0, 180], [None, None], [0, 2], 1, 1, 1, max_gap_us=2, mode="direction"))[0]
        self.assertEqual(midpoint.status, "ambiguous-direction")
        with self.assertRaisesRegex(InputError, "downsample_requires_filter"):
            list(interpolate_regular(values, [None] * 4, times, 0, 8, 2, max_gap_us=5))

    def test_spectral_batch_window_locality_and_decoded_onset(self):
        data = built_in("signal", "chirp-gap")
        original = spectral_frames(data, 0)
        self.assertEqual(len(original), 13)
        dc = tuple(stft([7.5] * 64, [i * 1_000_000 // 256 for i in range(64)], 256, 64, 16, remove_dc=True))
        self.assertEqual(tuple(spectral_cues(dc, 4))[0].status, "no-peak")
        self.assertEqual(sum(f.power is None for f in original), 4)
        values = [row.sample.value[0] if row.sample.value is not None else None for row in data.payload]
        times = [row.at_us for row in data.payload]
        full = tuple(stft(values, times, 256, 64, 16, remove_dc=True))
        self.assertEqual(original, full)
        for size in (1, 3, 8):
            split = tuple(frame for batch in stft_batches(values, times, 256, 64, 16, frames_per_batch=size, remove_dc=True) for frame in batch)
            self.assertEqual(split, full)
        values[90] += 0.6
        revised = tuple(stft(values, times, 256, 64, 16, remove_dc=True))
        windows = [i for i, (a, b) in enumerate(zip(full, revised)) if a != b]
        self.assertEqual(windows, [i for i, f in enumerate(full) if f.start_us <= times[90] <= f.end_us and f.power is not None])
        self.assertIn("data-start-us=", spectrogram(revised, ceiling=0.1))
        self.assertIn("data-source-b=", radial_recurrence(data, 0, 0.15))
        cues = tuple(spectral_cues(full, 4))
        self.assertEqual(sum(cue.mapped_hz is None for cue in cues), 4)
        self.assertTrue(all(cue.available_us > cue.center_us for cue in cues))
        audio = io.BytesIO()
        points = tuple(Point(cue.available_us, cue.mapped_hz, cue.status, (i,), None) for i, cue in enumerate(cues))
        metadata = write_cues(audio, points)
        self.assertEqual(metadata["onsets"], 9)
        audio.seek(0)
        with wave.open(audio) as recording:
            data = recording.readframes(recording.getnframes())
        for cue in cues:
            start = (cue.available_us - cues[0].available_us) * RATE // 1_000_000
            self.assertEqual(any(data[start * 2:(start + 64) * 2]), cue.mapped_hz is not None)

    def test_decoded_frames_check_masks_and_bound_mismatches(self):
        n = 21
        width, height = (384, 144)
        baseline = split_features(decode(activity(n)), n)
        changed = split_features(decode(activity(n, 6, 8.5)), n)
        with tempfile.TemporaryDirectory() as temp:
            a = Path(temp) / "before.ppm"
            b = Path(temp) / "after.ppm"
            for mirror in (False, True):
                a.write_bytes(ppm_bytes(render(baseline, width, height, mirror), width, height))
                for fault in (None, "palette", "blank"):
                    b.write_bytes(ppm_bytes(render(changed, width, height, mirror, fault), width, height))
                    result = measurement(n, 6, width, height, mirror, (a, b))
                    self.assertEqual(result["pass"], fault is None)
                    self.assertEqual(result["productQualification"], "unmeasured")
            b.write_bytes(b.read_bytes() + b"!ignored")
            with self.assertRaisesRegex(InputError, "ppm_payload"):
                measurement(n, 6, width, height, False, (a, b))


if __name__ == "__main__":
    unittest.main(verbosity=2)
