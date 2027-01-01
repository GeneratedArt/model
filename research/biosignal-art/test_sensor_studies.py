"""Conformance for disclosure gates, local visual edits and decoded synthetic sound."""

import copy
from dataclasses import replace
from io import BytesIO
import json
from math import cos, sin, tau
import unittest
import wave
from xml.etree import ElementTree

from studio import prepared_portrait, study

from art_inputs import InputError, decode
from atmospheric_study import fixtures as atmosphere, gauge_increments, vector_from
from bioart import Derivation, Grant, Session
from earth_space_study import fixtures as earth, scan
from fixture_inputs import reading, series, source
from kinetic import frame_position, kinetic_marks
from landscape import PROFILES, scan_field, terrain
from movement_study import fixtures as motion, rotate, segments
from portraits import portrait_sources, pulse_controls
from presentation import access_portrait, coarse_portrait, preview_events
from score_cards import abstract_marks, category_marks, graph_marks
from abstract_study import fixtures as abstract
from study_render import Mark, Style, mark_plate, parse_style, write_sound
from weather_canvas import station, weather_marks


def parse_image(svg):
    tree = ElementTree.fromstring(svg)
    return {int(node.get("data-slot")): ElementTree.tostring(node)
            for node in tree if "data-slot" in node.attrib}


def samples(marks, *, sound=True):
    wav = BytesIO()
    receipt = write_sound(wav, marks, Style(sound=sound))
    wav.seek(0)
    with wave.open(wav) as audio:
        if audio.getframerate() != 16000 or audio.getnchannels() != 2 or audio.getsampwidth() != 2:
            raise AssertionError("unchecked_pcm_layout")
        pcm = audio.readframes(audio.getnframes())
    width = receipt["clockSamplesPerSlot"] * 4
    return tuple(pcm[i:i + width] for i in range(0, len(pcm), width))


class ConsentCases(unittest.TestCase):
    def setUp(self):
        data = series("source-confidential", "ratio", [0.24] * 24, domain="biological")
        self.raw = decode(data)
        self.grant = Grant("account-confidential", "artwork-confidential", self.raw.source.id,
                           1, 200, frozenset({"preview", "derive", "save"}), (0, 1_600_000))
        self.session = Session(self.grant.subject)
        self.handle = self.session.admit(self.raw, self.grant, self.grant.artwork, 0)

    def test_derivation_is_session_bound_and_purpose_bound(self):
        outsider = Session("outsider")
        outsider.admit(self.raw, replace(self.grant, subject="outsider"), self.grant.artwork, 0)
        with self.assertRaisesRegex(InputError, "lineage_mismatch"):
            outsider.verify(self.handle, "derive", 0)
        with self.assertRaisesRegex(InputError, "lineage_mismatch"):
            self.session.verify(Derivation(self.grant.artwork, self.handle.receipts), "derive", 0)
        data = coarse_portrait(self.session, self.handle, self.raw, 0, channel=0, bounds=(0, 1))
        self.assertEqual(access_portrait(self.session, data, "save", 0)[0], (0, 0))
        for purpose in ("share", "training", "model", "device"):
            with self.assertRaises(InputError):
                access_portrait(self.session, data, purpose, 0)
        with self.assertRaisesRegex(InputError, "consent_denied"):
            access_portrait(self.session, data, "preview", 200)
        for obj in (self.grant, self.handle, data, access_portrait(self.session, data, "save", 0)[1]):
            self.assertNotIn("confidential", repr(obj))

    def test_window_scope_normalization_and_revocation(self):
        self.assertEqual(len(preview_events(self.session, self.handle, self.raw, 0)), 16)
        with self.assertRaisesRegex(InputError, "lineage_mismatch"):
            self.session.selection(self.handle, replace(self.raw), 0)
        with self.assertRaisesRegex(InputError, "source_window"):
            self.session.admit(self.raw, replace(self.grant, version=2, window_us=(10, 10)), self.grant.artwork, 0)
        with self.assertRaisesRegex(InputError, "source_window_empty"):
            self.session.admit(self.raw, replace(self.grant, version=2, window_us=(3_000_000, 4_000_000)), self.grant.artwork, 0)
        other = decode(series("other-channel", "ratio", [0.5] * 16, domain="biological"))
        other_handle = self.session.admit(
            other, replace(self.grant, source=other.source.id, window_us=None), self.grant.artwork, 0
        )
        mixture = self.session.combine((self.handle, other_handle), 0)
        self.session.revoke(self.raw.source.id)
        self.session.verify(other_handle, "save", 0)
        with self.assertRaisesRegex(InputError, "consent_denied"):
            self.session.verify(mixture, "preview", 0)
        with self.assertRaisesRegex(InputError, "consent_denied"):
            self.session.admit(self.raw, self.grant, self.grant.artwork, 0)

    def test_whole_source_picker_cannot_bypass_a_limited_window(self):
        from picker import Picker, demo_graph

        picker = Picker(self.grant.subject)
        picker.select(self.raw, self.grant, self.grant.artwork, 0)
        with self.assertRaisesRegex(InputError, "source_window_required"):
            picker.preview(0, demo_graph(), 0)
        with self.assertRaisesRegex(InputError, "source_window_required"):
            picker.allow_export("save", 0)
        self.assertEqual(picker.forget()["status"], "unavailable")

    def test_preview_rights_and_distinct_raw_sequences_have_same_release(self):
        def release(name, values, spacing, allowed_rights):
            raw = series(name, "ratio", values, spacing_us=spacing, domain="biological")
            raw["source"]["rights"] = allowed_rights
            ds = decode(raw)
            session = Session("fixture-account")
            grant = Grant("fixture-account", "fixture", ds.source.id, 1, 10,
                          frozenset({"preview", "derive", "save", "share"}))
            signed = session.admit(ds, grant, "fixture", 0)
            score = coarse_portrait(session, signed, ds, 0, channel=0, bounds=(0, 1))
            return session, score, preview_events(session, signed, ds, 0)
        a, pa, clock_a = release("hidden-first", [0.30] * 16, 10_000, "fixture-export")
        b, pb, clock_b = release("hidden-second", [0.47] * 16, 20_000, "preview-only")
        self.assertNotEqual(clock_a, clock_b)
        coarse_a = access_portrait(a, pa, "share", 0)
        self.assertEqual(coarse_a, access_portrait(b, pb, "preview", 0))
        with self.assertRaisesRegex(InputError, "source_rights"):
            access_portrait(b, pb, "share", 0)
        self.assertNotIn("hidden-", json.dumps(coarse_a))
        c, pc, _ = release("hidden-third", [0.30] * 8 + [None] * 8, 10_000, "fixture-export")
        self.assertEqual(access_portrait(c, pc, "save", 0)[0], (1, None))
        _, blown, _ = release("hidden-clipped", [0.3] * 8 + [2.0] * 8, 10_000, "fixture-export")
        self.assertEqual(blown.levels, (1, None))


class Studies(unittest.TestCase):
    def test_pulse_variability_uses_adjacent_intervals_and_preserves_a_gap(self):
        constant = decode(series("flat", "ms", [800] * 8, domain="biological", mode="interval"))
        self.assertEqual(pulse_controls(constant), ((75, 0),))
        changed = decode(series("alternating", "s", [0.75, 0.85] * 4, domain="biological", mode="interval"))
        rate, variation = pulse_controls(changed)[0]
        self.assertAlmostEqual(rate, 75.0)
        self.assertAlmostEqual(variation, 0.1)
        missing = decode(series("missing", "s", [0.8] * 3 + [None] + [0.8] * 4, domain="biological", mode="interval"))
        self.assertIsNone(pulse_controls(missing)[0])
        for item in portrait_sources():
            session, dataset, portrait = prepared_portrait(item)
            chunks, receipt = access_portrait(session, portrait, "preview", 0)
            self.assertEqual(receipt["slots"], len(chunks))
            self.assertFalse(receipt["orderable"])
            session.revoke(dataset.source.id)

    def test_weather_controls_follow_independent_inputs(self):
        self.assertEqual(vector_from(0, 400), (0, 0, None))
        a, b = vector_from(3, 359), vector_from(3, 1)
        self.assertAlmostEqual(a[0], -b[0])
        self.assertAlmostEqual(a[1], b[1])
        self.assertAlmostEqual(vector_from(3, 180)[1], -vector_from(3, 0)[1])
        baseline = station("storm-front")
        self.assertEqual((baseline.delayed, baseline.stale, baseline.saturated, baseline.gauge_resets), (1, 1, 1, 1))
        self.assertEqual(baseline.masked_light, 4)
        locked = station("storm-front", lock_wind=True, mute_rain=True)
        for a, b in zip(baseline.marks, locked.marks):
            self.assertEqual(a.level, b.level)
            self.assertEqual((b.pan, b.texture), (0, 0))
        self.assertTrue(any(x.texture > 0 for x in baseline.marks))
        originals = atmosphere()
        rain = originals["storm-front-rain"]
        inches = copy.deepcopy(rain)
        inches["channels"][0]["unit"] = "in"
        for row in inches["data"]:
            row["value"][0] /= 25.4
        args = decode(originals["storm-front"]), decode(originals["storm-front-wind"])
        a, b = weather_marks(*args, decode(rain)), weather_marks(*args, decode(inches))
        for first, second in zip(a.marks, b.marks):
            self.assertAlmostEqual(first.texture, second.texture)
            self.assertEqual(first.level, second.level)
        self.assertEqual(gauge_increments([0, 1, None, 2, 0, 1]),
                         (("missing", None), ("value", 1), ("missing", None),
                          ("missing", None), ("reset", None), ("value", 1)))

    def test_fixed_raster_field_mask_and_cell_edits(self):
        spec = earth()["spectral-sky"]
        dataset = decode(spec)
        p = PROFILES["spectral-sky"]
        options = {"band_order": p.bands, "datum": p.datum}
        initial = scan_field(dataset, "spectral-sky", "middle-band", **options)
        self.assertEqual(initial.masked_cells, 10)
        before = samples(initial.marks)
        self.assertTrue(all(not any(before[i]) for i, mark in enumerate(initial.marks) if mark.level is None))
        spec["data"]["cells"][23]["value"][1] = 0.05
        edited = scan_field(decode(spec), "spectral-sky", "middle-band", **options)
        after = samples(edited.marks)
        self.assertEqual([i for i, (a, b) in enumerate(zip(before, after)) if a != b], [23])
        a, b = parse_image(mark_plate(initial.marks, Style())), parse_image(mark_plate(edited.marks, Style()))
        self.assertEqual([i for i in a if a[i] != b[i]], [23])
        reversed_view = scan_field(dataset, "spectral-sky", "middle-band", reverse=True, **options)
        self.assertEqual(reversed_view.slots[:12], tuple(range(11, -1, -1)))
        self.assertEqual(reversed_view.masked_cells, initial.masked_cells)
        with self.assertRaisesRegex(InputError, "field_semantics"):
            scan_field(dataset, "spectral-sky", "middle-band", band_order=p.bands[::-1], datum=p.datum)
        depth = earth()["depth"]
        depth["data"]["cells"][0] = reading(-1)
        with self.assertRaisesRegex(InputError, "depth_convention"):
            scan(decode(depth), 0, frame="fixture-grid-v1", cell_pitch_m=4, positive_depth=True)
        seismic = terrain("seismic")
        self.assertTrue(any(m.pan < 0 for m in seismic.marks))

    def test_motion_uses_shared_time_and_preserves_lost_tracking(self):
        items = motion()
        trace = segments(decode(items["gesture"]))
        self.assertEqual(len(trace), 2)
        self.assertEqual(frame_position(trace, 6, 24), frame_position(trace, 15, 60))
        self.assertEqual(frame_position(trace, 12, 24), frame_position(trace, 30, 60))
        self.assertIsNone(frame_position(trace, 9, 25))  # 360 ms lost tracking
        self.assertAlmostEqual(rotate((cos(tau / 8), 0, 0, sin(tau / 8)), (1, 0, 0))[1], 1)
        self.assertEqual(rotate((1, 0, 0, 0), (0, 0, 9.80665)), (0, 0, 9.80665))
        self.assertEqual(decode(items["proximity"]).payload[18].sample.status, "missing")
        self.assertEqual(decode(items["gyroscope"]).channels[2].unit, "rad/s")
        front, mirror = kinetic_marks("chronoplate"), kinetic_marks("chronoplate", view="mirror")
        self.assertEqual(len(front), len(mirror))
        self.assertTrue(any(m.level is None for m in front))
        for a, b in zip(front, mirror):
            if a.level is not None:
                self.assertAlmostEqual(a.x + b.x, 1)
                self.assertEqual(a.y, b.y)
                self.assertEqual(a.note, b.note)

    def test_abstract_studies_preserve_label_and_edge_locality(self):
        x = category_marks(["first", "second", "first", "second"])
        self.assertEqual(x, category_marks(["new", "alternate", "new", "alternate"]))
        graph = abstract()["network"]
        tidy = graph_marks(decode(graph))
        graph["data"]["nodes"].reverse()
        graph["data"]["edges"].reverse()
        self.assertEqual(tidy, graph_marks(decode(graph)))
        graph["data"]["edges"][0]["weight"] = 0.13
        after = graph_marks(decode(graph))
        self.assertEqual(sum(a != b for a, b in zip(samples(tidy), samples(after))), 1)
        names = ("network", "type-score", "categories", "event-score", "recurrence", "phase")
        for name in names:
            score = abstract_marks(name)
            with self.subTest(name=name):
                self.assertTrue(parse_image(mark_plate(score, Style())))
                self.assertTrue(any(any(chunk) for chunk in samples(score)))
                self.assertFalse(any(any(chunk) for chunk in samples(score, sound=False)))
        self.assertIsNone(abstract_marks("phase")[40].level)

    def test_recipe_edits_and_silence_leave_fixed_slot_clock(self):
        marks, lineage = study("portrait", "breathing")
        self.assertEqual(lineage["timing"], "fixed-presentation-grid")
        style = parse_style({"version": 1, "palette": "amber", "stepMs": 140,
                             "size": 0.7, "ink": 0.65, "sound": False})
        self.assertNotEqual(mark_plate(marks, style), mark_plate(marks, Style()))
        self.assertEqual(mark_plate(marks, Style()), mark_plate(marks, Style()))
        left, right = samples([Mark(0.5, 0.5, 0.5, pan=-1), Mark(0.5, 0.5, 0.5, pan=1)])
        self.assertTrue(any(left))
        self.assertTrue(any(right))
        self.assertFalse(any(left[i + 2] | left[i + 3] for i in range(0, len(left), 4)))
        self.assertFalse(any(right[i] | right[i + 1] for i in range(0, len(right), 4)))


if __name__ == "__main__":
    unittest.main(verbosity=2)
