import copy
from dataclasses import replace
import io
import json
import math
from pathlib import Path
import struct
import tempfile
import unittest
import wave
from xml.etree import ElementTree

from bootstrap import connect

connect()

from art_inputs import (
    InputError,
    KINDS,
    decode,
    read_binary,
    read_csv,
    read_jsonl,
    strict_json,
)
from art_mapping import Feature, change_spans, direction, parse_control, present, route
from bioart import Grant, Session, public_status, split_features
from fixture_inputs import reading, series, source
from picker import Picker, built_in, demo_graph, describe, features, load_local
from run_support import mark_svg as svg
from recorded import OSC_MESSAGE
from sonify import write_cues
from split_locality import activity, compare, digest, encode, render
import abstract_study
import atmospheric_study
import biosignal_study
import earth_space_study
import movement_study
import signal_views


def make_picker(dataset, *, purposes=frozenset({"preview", "derive"})):
    picker = Picker("fixture-account")
    picker.select(
        dataset,
        Grant("fixture-account", "study", dataset.source.id, 1, 2000, purposes),
        "study",
        0,
    )
    return picker


def jsonl(dataset):
    header = {k: v for k, v in dataset.items() if k != "data"}
    return (
        "\n".join(json.dumps(x) for x in [header, *dataset["data"]]) + "\n"
    ).encode()


class InputCases(unittest.TestCase):
    def test_every_tag_has_positive_and_refusal(self):
        raw = list(abstract_study.fixtures().values()) + list(
            movement_study.fixtures().values()
        )
        raw += list(earth_space_study.fixtures().values())
        raw += [
            source(
                "path",
                "path",
                "1",
                [{"id": "a", "position": [8, 1], **reading(0.3)}],
                frame="screen-y-down",
            ),
            source(
                "volume",
                "volume",
                "1",
                {
                    "shape": [1, 1, 1],
                    "axisUnits": ["m", "m", "m"],
                    "cells": [reading(0.2)],
                },
                frame="right-handed",
            ),
        ]
        checked = set()
        for candidate in raw:
            kind = candidate["kind"]
            with self.subTest(kind=kind, id=candidate["source"]["id"]):
                self.assertEqual(decode(candidate).kind, kind)
                checked.add(kind)
                bad = dict(candidate, **{"data": [{"script": "unsupported"}]})
                with self.assertRaises(InputError):
                    decode(bad)
        self.assertEqual(checked, KINDS)

    def test_units_zero_missing_estimated_and_arrival(self):
        meters = decode(
            series("meters", "m", [0, None, 0.0254, reading(0.06, "estimated")])
        )
        inches = decode(
            series("inches", "in", [0, None, 1, reading(0.06 / 0.0254, "estimated")])
        )
        self.assertEqual(
            [x.sample.value for x in meters.payload[:3]],
            [x.sample.value for x in inches.payload[:3]],
        )
        self.assertEqual(meters.payload[0].sample.status, "value")
        self.assertEqual(meters.payload[1].sample.status, "missing")
        self.assertEqual(meters.payload[3].sample.status, "estimated")
        channel = make_picker(inches).inspect(0)["channels"][0]
        self.assertEqual((channel["sourceUnit"], channel["unit"]), ("in", "m"))
        self.assertEqual(meters.payload[1].arrived_us - meters.payload[1].at_us, 50)
        wrong = series("wrong", "1", [0, 0], times=[1, 1])
        with self.assertRaisesRegex(InputError, "time_order"):
            decode(wrong)
        with self.assertRaisesRegex(InputError, "duplicate_key"):
            strict_json(b'{"version":1,"version":2}')
        with self.assertRaisesRegex(InputError, "source_not_synthetic"):
            altered = series("test", "m", [1])
            altered["source"]["sensitivity"] = "personal"
            decode(altered)

    def test_csv_jsonl_binary_agree(self):
        spec = series("equivalent", "m", [0.5, 0.75], spacing_us=100_000)
        meta = {k: v for k, v in spec.items() if k != "data"}
        heading = b"atUs,arrivedUs,status,value,uncertainty,unit\n"
        rows = b"0,0,value,0.5,0.02,m\n100000,100000,value,0.75,0.02,m\n"
        binary = struct.pack(
            "<4sIQddQdd", b"ASV1", 2, 0, 0.5, 0.02, 100_000, 0.75, 0.02
        )
        csv_set = read_csv(heading + rows, meta)
        self.assertEqual(csv_set.payload, read_binary(binary, meta).payload)
        self.assertEqual(
            [r.sample for r in csv_set.payload],
            [r.sample for r in read_jsonl(jsonl(spec)).payload],
        )
        with self.assertRaisesRegex(InputError, "mixed_units"):
            read_csv(heading + rows.replace(b",m\n", b",mm\n"), meta)
        with self.assertRaisesRegex(InputError, "binary_layout"):
            read_binary(binary[:-1], meta)
        with self.assertRaisesRegex(InputError, "input_byte_limit"):
            read_jsonl(b" " * (1_048_577))
        with self.assertRaisesRegex(InputError, "shape_bounds"):
            decode(
                source(
                    "matrix",
                    "matrix",
                    "1",
                    {
                        "shape": [1234, 1234],
                        "axisUnits": ["1", "1"],
                        "cells": [reading(1)],
                    },
                )
            )

    def test_recorded_bundles_and_offset_observations(self):
        from recorded import read_observations, read_osc

        meta = source("events", "recorded-fixture", "1", [])
        del meta["data"]
        packet = (
            struct.pack(">8sQI", b"#bundle\0", 1 << 60, len(OSC_MESSAGE) + 8)
            + OSC_MESSAGE
            + struct.pack(">ff", 0.25, 0.125)
        )
        record = b"OSC1" + struct.pack(">I", len(packet)) + packet
        self.assertEqual(read_osc(record, meta).payload[0].sample.value, (0.25,))
        # Daylight-saving fallback with explicit offsets still describes distinct moments.
        rows = [
            {
                "phenomenonTime": f"2026-11-01T01:10:00-{offset}:00",
                "resultTime": f"2026-11-01T01:10:02-{offset}:00",
                "status": "value",
                "result": 1,
                "uncertainty": 0.25,
            }
            for offset in ("04", "05")
        ]
        observations = read_observations(json.dumps({"value": rows}).encode(), meta)
        self.assertEqual(observations.payload[1].at_us, 3_600_000_000)
        self.assertEqual(observations.payload[0].arrived_us, 2_000_000)
        rows[0]["phenomenonTime"] = "2026-11-01T01:10:00"
        with self.assertRaisesRegex(InputError, "timestamp_offset_required"):
            read_observations(json.dumps({"value": rows}).encode(), meta)
        with tempfile.TemporaryDirectory() as temporary:
            folder = Path(temporary)
            (folder / "test.osc").write_bytes(record)
            self.assertEqual(
                load_local(folder, "test.osc", approved_synthetic=True, metadata=meta),
                read_osc(record, meta),
            )

    def test_input_order_categories_graph_keep_identity(self):
        graph = abstract_study.fixtures()["network"]
        shuffled = copy.deepcopy(graph)
        shuffled["data"]["edges"].reverse()
        shuffled["data"]["nodes"].reverse()
        self.assertEqual(decode(graph), decode(shuffled))
        profile = make_picker(decode(graph)).inspect(0)
        self.assertEqual(profile["kind"], "graph")
        self.assertEqual(profile["presentationOrder"], "stable-edge-id")
        self.assertEqual(profile["presentationIntervalUs"], 100_000)
        self.assertIsNone(profile["clockErrorUs"])
        self.assertEqual(
            abstract_study.transitions(["east", "up", "east"]),
            ((("east", "up"), 1), (("up", "east"), 1)),
        )
        with self.assertRaisesRegex(InputError, "not_tree"):
            abstract_study.tree_depths("a", [("a", "b"), ("b", "a")])
        self.assertIsNone(abstract_study.complex_phase(0, 0))
        self.assertEqual(abstract_study.text_shape("a  bc"), ((1, 0), (2, 2)))
        self.assertNotIn("Paleness", json.dumps(abstract_study.fixtures()))


class PrivacyCases(unittest.TestCase):
    def test_bound_purpose_expiry_revocation_and_account(self):
        source_data = built_in("biosignal", "breathing")
        session = Session("account")
        grant = Grant(
            "account",
            "piece",
            source_data.source.id,
            1,
            300,
            frozenset({"preview", "derive"}),
        )
        provenance = session.admit(source_data, grant, "piece", 0)
        session.verify(provenance, "derive", 299)
        for purpose in ("save", "share", "training", "device"):
            with self.assertRaises(InputError):
                session.verify(provenance, purpose, 0)
        with self.assertRaisesRegex(InputError, "consent_denied"):
            Session("different").admit(source_data, grant, "piece", 0)
        with self.assertRaisesRegex(InputError, "consent_denied"):
            session.verify(provenance, "preview", 300)
        other = built_in("biosignal", "conductance")
        allowed = session.admit(
            other, replace(grant, source=other.source.id), "piece", 0
        )
        mix = session.combine((provenance, allowed), 1)
        session.revoke(source_data.source.id)
        session.verify(allowed, "preview", 0)
        with self.assertRaisesRegex(InputError, "consent_denied"):
            session.verify(mix, "preview", 0)
        with self.assertRaisesRegex(InputError, "consent_denied"):
            session.admit(source_data, grant, "piece", 0)
        self.assertNotIn(source_data.source.id, json.dumps(public_status(True)))

    def test_picker_start_stop_forget_and_restrict_export(self):
        data = built_in("biosignal", "breathing")
        picker = make_picker(data)
        self.assertEqual(
            picker.start_replay(0), {"status": "offline-replay", "live": False}
        )
        picker.stop()
        profile = picker.inspect(0)
        self.assertNotIn(data.source.id, json.dumps(profile))
        _legend, points = picker.preview(0, demo_graph(), 0)
        self.assertIsNone(points["resonance"][27].value)
        with self.assertRaises(InputError):
            picker.allow_export("share", 0)
        self.assertFalse(picker.forget()["orderable"])
        picker.forget()
        with self.assertRaisesRegex(InputError, "selection_required"):
            picker.start_replay(0)
        self.assertFalse(any(row["live"] for row in describe()))

    def test_local_file_admission_refusal_and_all_readers(self):
        data = series("local-fixture", "m", [0.2, 0.7])
        meta = {k: v for k, v in data.items() if k != "data"}
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            (directory / "sample.jsonl").write_bytes(jsonl(data))
            (directory / "sample.csv").write_bytes(
                b"atUs,arrivedUs,status,value,uncertainty,unit\n0,0,value,0.2,0.02,m\n"
            )
            (directory / "sample.asv").write_bytes(
                struct.pack("<4sIQdd", b"ASV1", 1, 0, 0.2, 0.02)
            )
            for path, metadata in [
                ("sample.jsonl", None),
                ("sample.csv", meta),
                ("sample.asv", meta),
            ]:
                with self.assertRaisesRegex(InputError, "source_permission_required"):
                    load_local(
                        directory, path, approved_synthetic=False, metadata=metadata
                    )
                selected = load_local(
                    directory, path, approved_synthetic=True, metadata=metadata
                )
                picker = make_picker(selected)
                self.assertEqual(
                    picker.preview(0, demo_graph(), 0)[1]["mark-height"][0].value, 0.2
                )
                picker.forget()
            with self.assertRaisesRegex(InputError, "unsupported_filename"):
                load_local(directory, "sub/sample.jsonl", approved_synthetic=True)

    def test_coarse_fixture_is_many_to_one(self):
        from bioart import quantize_private

        self.assertEqual(
            quantize_private([0.54] * 8), quantize_private([0.51, 0.57] * 4)
        )
        self.assertEqual(len(biosignal_study.coarse_breathing_score()), 8)
        self.assertEqual(
            built_in("biosignal", "band-power").payload[16].sample.status, "censored"
        )


class MappingCases(unittest.TestCase):
    def test_paired_mapping_preserves_lock_across_four_sources(self):
        for domain, name, limits, index in [
            ("biosignal", "breathing", (0, 1), 12),
            ("atmospheric", "clear-day", (280, 305), 21),
            ("earth", "depth", (0, 75), 65),
            ("motion", "gesture", (-2, 2), 9),
        ]:
            dataset = built_in(domain, name)
            trace = features(dataset, 0)
            old = trace[index]
            with self.subTest(name=name):
                edited = (
                    trace[:index]
                    + (replace(old, value=old.value + 0.1),)
                    + trace[index + 1 :]
                )
                graph = demo_graph(*limits)
                _legend, original = present(graph, trace)
                _, changes = present(graph, edited)
                spans = change_spans(original, changes)
                self.assertEqual(spans["fixed-hue"], ())
                self.assertEqual(spans["mark-height"], ((index, (old.index,)),))
                self.assertGreater(
                    changes["mark-height"][index].value,
                    original["mark-height"][index].value,
                )
                self.assertEqual(spans["resonance"], ((index, (old.index,)),))
                _, muted = present(graph, trace, muted=True, static=True)
                self.assertEqual(len(muted["mark-height"]), 1)
                self.assertNotIn("resonance", muted)
                self.assertEqual(present(graph, trace)[1], original)
                self.assertEqual(
                    ElementTree.fromstring(svg(changes["mark-height"])).get("width"),
                    "640",
                )

    def test_audio_parameters_have_bounded_onsets_and_a_missing_gap(self):
        dataset = built_in("biosignal", "breathing")
        _, output = present(demo_graph(), features(dataset, 0))
        file = io.BytesIO()
        metadata = write_cues(file, output["resonance"])
        file.seek(0)
        with wave.open(file) as recording:
            frames = recording.readframes(recording.getnframes())
            self.assertEqual(recording.getframerate(), 16_000)
            self.assertEqual(recording.getnchannels(), 1)
        self.assertEqual(metadata["onsets"], 63)
        self.assertEqual(frames[27 * 3200 : 28 * 3200], bytes(3200))
        self.assertNotEqual(frames[80:160], bytes(80))

    def test_causal_mean_and_estimate_skip_measured_gap(self):
        control = parse_control(
            {
                "id": "height",
                "target": "geometry",
                "unit": "normalized",
                "rationale": "local-mean",
                "association": "literal",
                "steps": [{"op": "mean", "settings": [2]}],
                "limit": [0, 1],
                "gap": "mask",
                "seed": 1,
                "locked": None,
            }
        )
        values = (0.0, 0.5, None, 0.1, 0.8)
        trace = tuple(
            Feature(i, i * 5, "value" if v is not None else "missing", v)
            for i, v in enumerate(values)
        )
        actual = route(trace, control)
        self.assertEqual([r.value for r in actual], [0.0, 0.25, None, 0.1, 0.45])
        self.assertEqual(actual[-1].influence, (3, 4))
        self.assertEqual(actual[3].influence, (3,))
        self.assertAlmostEqual(direction(359, 1, 0.5) % 360, 0, places=7)
        self.assertIsNone(direction(0, 180, 0.5))

    def test_split_edits_pixel_locality_and_adversarial_controls(self):
        for count in (12, 21):
            baseline = split_features(decode(activity(count)), count)
            self.assertEqual(baseline["states"][1], "rest")
            self.assertIsNone(baseline["controls"][4])
            self.assertEqual(baseline["gapVerdict"], "supported")
            self.assertEqual(digest(json.loads(encode(baseline))), digest(baseline))
            for width, height in ((256, 96), (384, 144)):
                for mirror in (False, True):
                    before = render(baseline, width, height, mirror)
                    for index in (i for i in range(count) if i != 4):
                        edited = split_features(
                            decode(activity(count, index, 8.5)), count
                        )
                        after = render(edited, width, height, mirror)
                        result = compare(
                            before, after, count, index, width, height, mirror
                        )
                        self.assertTrue(
                            result["pass"], (count, width, mirror, index, result)
                        )
                    edited = split_features(decode(activity(count, 6, 8.5)), count)
                    for fault in (
                        "palette",
                        "global-seed",
                        "autoscale",
                        "fabricate-zero",
                        "shift-labels",
                        "blank",
                        "frozen",
                    ):
                        baseline_with_fault = render(
                            baseline, width, height, mirror, fault
                        )
                        candidate = render(edited, width, height, mirror, fault)
                        reference = (
                            baseline_with_fault
                            if fault in {"global-seed", "frozen"}
                            else before
                        )
                        self.assertFalse(
                            compare(
                                reference, candidate, count, 6, width, height, mirror
                            )["pass"],
                            fault,
                        )
        self.assertEqual(
            split_features(decode(activity(12, gap=0)), 12)["gapVerdict"],
            "unresolved_gap",
        )


class NumericCases(unittest.TestCase):
    def test_spectrum_oracle_equal_means_and_boundary_effects(self):
        hz = 128
        times = tuple(round(i * 1_000_000 / hz) for i in range(256))
        for frequency in [7, 21]:
            values = tuple(math.sin(math.tau * frequency * i / hz) for i in range(256))
            bins = signal_views.fft(values[:128])
            expected = sum(
                values[i]
                * complex(
                    math.cos(-math.tau * i * frequency / 128),
                    math.sin(-math.tau * i * frequency / 128),
                )
                for i in range(128)
            )
            self.assertAlmostEqual(abs(bins[frequency] - expected), 0, places=10)
            window = next(signal_views.stft(values, times, hz, 128, 64))
            self.assertEqual(
                max(range(len(window.power)), key=window.power.__getitem__), frequency
            )
            self.assertEqual(window.bin_hz, 1)
            short = next(signal_views.stft(values, times, hz, 64, 32))
            self.assertEqual(short.bin_hz, 2)
            self.assertGreater(
                window.end_us - window.start_us, short.end_us - short.start_us
            )
        self.assertEqual(
            next(
                signal_views.stft([2.0] * 256, times, hz, 128, 64, taper="rectangular")
            ).power[0],
            4,
        )
        self.assertEqual(
            max(next(signal_views.stft([0.0] * 256, times, hz, 128, 64)).power), 0
        )
        with self.assertRaisesRegex(
            InputError, "irregular_sampling_requires_resampling"
        ):
            list(
                signal_views.stft(
                    values, (times[0], times[1] + 4, *times[2:]), hz, 128, 64
                )
            )

    def test_wavelet_impulse_gaps_and_recurrence(self):
        hz = 128
        times = tuple(round(i * 1_000_000 / hz) for i in range(129))
        impulse = [0.0] * 129
        impulse[64] = 1.0
        _, frequency, row = next(signal_views.wavelet(impulse, times, hz, [4], 1))
        self.assertGreater(frequency, 0)
        self.assertEqual(
            max((item for item in row if item[1] is not None), key=lambda x: x[1])[0],
            times[64],
        )
        self.assertEqual(row[0][2], "outside-valid-region")
        impulse[68] = None
        self.assertEqual(
            next(signal_views.wavelet(impulse, times, hz, [4], 1))[2][64][2],
            "missing-window",
        )
        self.assertEqual(
            next(signal_views.stft(impulse, times, hz, 128, 64)).status,
            "missing-window",
        )
        self.assertEqual(
            signal_views.recurrence([0.1, None, 0.2], 0.2)[0], (True, None, True)
        )
        self.assertIsNone(signal_views.autocorrelation([0.2] * 20, 2)[1][2])
        self.assertEqual(
            signal_views.window_summary([1, None, 0], 2, 1)[-1], (1, 0.5, None)
        )

    def test_alignment_domain_geometry(self):
        self.assertEqual(atmospheric_study.vector_from(0, None), (0.0, 0.0, None))
        self.assertAlmostEqual(atmospheric_study.vector_from(5, 359)[1], -5, places=2)
        self.assertEqual(
            atmospheric_study.gauge_increments([0, 2, 0, 1])[-2:],
            (("reset", None), ("value", 1)),
        )
        sky = built_in("earth", "spectral-sky")
        scan = earth_space_study.scan(sky, 0, frame="fixture-grid-v1", cell_pitch_m=1)
        self.assertIsNone(scan[3].value)
        depth = built_in("earth", "depth")
        reverse = earth_space_study.scan(
            depth, 0, frame="fixture-grid-v1", cell_pitch_m=1, reverse=True
        )
        self.assertEqual(reverse[0].index, 15)
        self.assertTrue(
            any(x.sample.value[0] < 0 for x in built_in("earth", "seismic").payload)
        )
        sq = math.sqrt(0.5)
        for q in [(sq, 0, 0, sq), (-sq, 0, 0, -sq)]:
            observed = movement_study.rotate(q, (1, 0, 0))
            self.assertTrue(all(abs(a - b) < 1e-8 for a, b in zip(observed, (0, 1, 0))))
        parts = movement_study.segments(built_in("motion", "gesture"))
        self.assertEqual([len(x) for x in parts], [18, 30])
        equal_distance = movement_study.sample_distance(parts[0], 24)
        self.assertEqual(len(equal_distance), 24)
        for a, b in zip(
            movement_study.turn_controls(parts[0]),
            movement_study.turn_controls(parts[0], 2),
        ):
            self.assertAlmostEqual(a[1] / 2, b[1])
            self.assertEqual(a[0] * 2, b[0])


if __name__ == "__main__":
    unittest.main(verbosity=2)
