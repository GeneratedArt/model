"""Regression cases for independently observable structure and non-destructive edits."""

import copy
from collections import Counter
from dataclasses import replace
from hashlib import sha256
from pathlib import Path
import tempfile
import unittest
from xml.etree import ElementTree

from comparative import RECIPE, produce, read_recipe
from craft_studies import artwork, verify, weave
from design_studies import COPY, poster, repeat_tile
from editable import ablations, compare_edit, edit, geometry_digest, observed
from form_grammar import DEFAULT_PALETTE, PROFILES, Refusal, diagram, original, plan
from instruction_score import Replay, Score, STUDIES, parse_score
from layout_series import (
    COMPARISONS,
    LayoutControls,
    check_poster,
    seam_signatures,
    studies,
)
from synchronized import ViewControls, comparison, visible_perspective
from viewpoints import COURTYARD, HELD_OUT

SVG = "{http://www.w3.org/2000/svg}"


def geometry_nodes(root):
    return [
        dict((k, v) for k, v in e.attrib.items() if k not in {"fill", "stroke"})
        for e in root.iter()
    ]


class ComparativeTests(unittest.TestCase):
    def test_operator_ablations_measure_coordinates_and_preserve_unrelated_layers(self):
        for profile in PROFILES:
            changes = ablations(profile)
            self.assertEqual(len(changes), 15)
            self.assertTrue(
                all(entry["measurableEffect"] for entry in changes.values())
            )
            self.assertTrue(all(entry["changedIds"] for entry in changes.values()))
        recipe = original()
        revised, receipt = compare_edit(recipe, "light", 3)
        self.assertEqual(receipt["changedLayers"], ["lighting"])
        self.assertEqual(observed(diagram(revised))["light-band-count"], 3)
        restored = edit(revised, {"light": dict(recipe.controls)["light"]})
        self.assertEqual(
            geometry_digest(diagram(restored)), geometry_digest(diagram(recipe))
        )
        pinned = plan(
            {
                "version": 1,
                "profile": "axial",
                "context": "contemporary",
                "requested": {},
                "required": {},
                "locks": {"light": 3},
                "bindings": {},
                "subject": "courtyard-marker",
            }
        )
        with self.assertRaisesRegex(Refusal, "protected_control_conflict"):
            edit(pinned, {"light": 2})

    def test_projection_convergence_culling_aperture_and_monochrome(self):
        color, forward = comparison(scene="held-out")
        gray, _ = comparison(scene="held-out", monochrome=True)
        self.assertNotEqual(color, gray)
        self.assertEqual(
            geometry_nodes(ElementTree.fromstring(color)),
            geometry_nodes(ElementTree.fromstring(gray)),
        )
        self.assertEqual(forward["subjectIds"], [box.id for box in HELD_OUT])
        self.assertTrue(
            all(
                set(v["subjectIds"]) == set(forward["subjectIds"])
                for v in forward["views"]
            )
        )
        marks = visible_perspective(HELD_OUT, forward["convergence"][1])
        guides = {part.id: part.coordinates for part in marks}
        for name in ("orthogonal-l", "orthogonal-r"):
            x, y, u, v = guides[name]
            px, py = forward["convergence"]
            self.assertAlmostEqual((u - x) * (py - y), (v - y) * (px - x))
        self.assertTrue(
            all(
                sum(p.id.startswith(b.id + "-side") for p in marks) <= 1
                for b in HELD_OUT
            )
        )
        reverse = comparison(
            scene="held-out", tick=0, config=ViewControls(reverse=True)
        )[1]
        opening = comparison(scene="held-out", tick=7)[1]
        self.assertEqual(reverse["viewWindow"], opening["viewWindow"])
        self.assertEqual(reverse["revealedIds"], opening["revealedIds"])
        with self.assertRaisesRegex(Refusal, "occlusion_conflict"):
            visible_perspective(
                (COURTYARD[0], replace(COURTYARD[0], id="collision")), 160
            )

    def test_fixed_copy_controls_all_media_and_meshes_have_closed_parts(self):
        seen = set()
        for profile in COMPARISONS:
            assets, proof = studies(profile, 4)
            self.assertEqual(tuple(proof["copy"]), COPY)
            self.assertEqual(tuple(proof["palette"]), DEFAULT_PALETTE)
            self.assertGreaterEqual(proof["minimumContrast"], 4.5)
            self.assertNotEqual(assets["poster"], assets["ablation"])
            self.assertEqual(
                geometry_nodes(ElementTree.fromstring(assets["poster"])),
                geometry_nodes(ElementTree.fromstring(assets["grayscale"])),
            )
            seen.add(tuple(assets[key] for key in ("poster", "tile", "object")))
            edges = Counter()
            vertices = 0
            for line in assets["object"].splitlines():
                if line.startswith("v "):
                    vertices += 1
                if line.startswith("f "):
                    face = [int(value) for value in line.split()[1:]]
                    self.assertTrue(all(0 < index <= vertices for index in face))
                    edges.update(
                        tuple(sorted(pair)) for pair in zip(face, face[1:] + face[:1])
                    )
            self.assertTrue(edges)
            self.assertEqual(set(edges.values()), {2})
        self.assertEqual(len(seen), len(COMPARISONS))
        base, before = studies("workshop-grid", 4)
        edited, after = studies("workshop-grid", 4, LayoutControls(thickness_mm=3.0))
        self.assertEqual(before, after)
        self.assertEqual(base["poster"], edited["poster"])
        self.assertEqual(base["tile"], edited["tile"])
        self.assertNotEqual(base["object"], edited["object"])
        bad = poster("editorial-grid")
        bad = (replace(bad[0], coordinates=(555, 61, 14)), *bad[1:])
        with self.assertRaisesRegex(Refusal, "layout_overflow"):
            check_poster(bad, "editorial-grid")
        tile = repeat_tile("editorial-grid")
        bad_seam = (replace(tile[0], coordinates=(0, 24, 192, 23)), *tile[1:])
        with self.assertRaisesRegex(Refusal, "layout_tile_seam"):
            seam_signatures(bad_seam)

    def test_weave_requires_actual_intersection_and_matching_boundaries(self):
        valid = weave(spacing=0.07, clear_crossings=True, color_phase=3)
        self.assertEqual(verify(valid)["crossings"], 48)
        self.assertIn("underpass-mask", artwork(valid))
        # Equal span, color and orientation at a displaced position is still invalid.
        last = valid.lines[-1]
        offset = tuple(
            v + 1 if i % 2 == 0 else v for i, v in enumerate(last.coordinates)
        )
        with self.assertRaisesRegex(Refusal, "crossing_geometry"):
            verify(
                replace(
                    valid, lines=valid.lines[:-1] + (replace(last, coordinates=offset),)
                )
            )
        first = valid.lines[0]
        x, y, u, v = first.coordinates
        rotated = replace(first, coordinates=(192 - y, x, 192 - v, u))
        with self.assertRaisesRegex(Refusal, "seam_discontinuity"):
            verify(replace(valid, lines=(rotated,) + valid.lines[1:]))
        with self.assertRaisesRegex(Refusal, "duplicate_line"):
            verify(replace(valid, lines=valid.lines + (last,)))
        with self.assertRaisesRegex(Refusal, "repeat_width"):
            weave(size=40)
        with self.assertRaisesRegex(Refusal, "contextual_motif"):
            weave(motif="named-identity")

    def test_motion_disambiguates_camera_optical_world_and_persistence(self):
        optical = Replay("optical", reduced=False)
        self.assertEqual(optical.world(), optical.seek(6).world())
        self.assertEqual(optical, optical.advance())
        self.assertEqual(optical.play().advance().frame, 1)
        self.assertEqual(optical.seek(6).pause().advance().frame, 6)
        self.assertFalse(optical.seek(23).play().advance().playing)
        self.assertFalse(Replay("optical").play().playing)
        self.assertEqual(Replay("optical").world(), Replay("contour").world())
        camera = Replay("camera", reduced=False)
        self.assertEqual(camera.world(), camera.seek(6).world())
        self.assertNotEqual(camera.screen(), camera.seek(6).screen())
        kinetic = Replay("kinetic", reduced=False)
        self.assertNotEqual(kinetic.world(), kinetic.seek(6).world())
        trail = Replay("trail", reduced=False).seek(6)
        self.assertEqual(
            trail.receipt()["sceneLandmarks"],
            kinetic.seek(6).receipt()["sceneLandmarks"],
        )
        self.assertGreater(len(trail.world()), len(kinetic.world()))
        worlds = {
            geometry_digest(Replay(mode, reduced=False).seek(6).world())
            for mode in STUDIES
        }
        self.assertGreaterEqual(len(worlds), 8)
        with self.assertRaisesRegex(Refusal, "optical_aliasing"):
            Replay("optical", Score(density=14, viewport=160), reduced=False)
        with self.assertRaisesRegex(Refusal, "unknown_instruction"):
            parse_score(RECIPE["motion"] | {"instruction": "recurse"})
        with self.assertRaisesRegex(Refusal, "score_fields"):
            parse_score(RECIPE["motion"] | {"seed": 3})

    def test_replay_source_withdrawal_changes_provenance_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            proof = produce(root / "with-context", RECIPE)
            self.assertEqual(RECIPE, read_recipe(root / "with-context" / "recipe.json"))
            for path, digest in proof["sha256"].items():
                content = (root / "with-context" / path).read_bytes()
                self.assertEqual(digest, sha256(content).hexdigest())
                if path.endswith(".svg"):
                    svg = ElementTree.fromstring(content)
                    self.assertIsNone(svg.find(f".//{SVG}image"))
            choice = proof["context"]["neutral-star"]["references"][0]
            self.assertTrue(choice["citations"])
            source = choice["citations"][0]["source"]
            withdrawn = produce(root / "withdrawn", RECIPE, withdrawals=[source])
            free = produce(root / "context-free", RECIPE, context=False)
            self.assertEqual(proof["sha256"], withdrawn["sha256"])
            self.assertEqual(proof["sha256"], free["sha256"])
            self.assertNotEqual(proof["context"], withdrawn["context"])
            self.assertTrue(
                all(
                    not row["references"] and row["assetPermission"] == "none"
                    for row in free["context"].values()
                )
            )
            malformed = copy.deepcopy(RECIPE)
            malformed["version"] = True
            with self.assertRaisesRegex(Refusal, "recipe_version"):
                produce(root / "invalid", malformed)
            self.assertFalse((root / "invalid").exists())
            repeated = root / "repeated.json"
            repeated.write_text('{"sample": 4, "sample": 2}')
            with self.assertRaisesRegex(Refusal, "duplicate_recipe_field"):
                read_recipe(repeated)


if __name__ == "__main__":
    unittest.main(verbosity=2)
