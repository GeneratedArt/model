import copy
from dataclasses import replace
import math
from pathlib import Path
import tempfile
import unittest
from xml.etree import ElementTree

import studio
from art_history import Graph, Refusal as HistoryRefusal, read_json
import abstraction
from dossier import audit
import craft_studies
import design_studies
import form_grammar
import techniques
import viewpoints


def case_graph(review=False, sensitive=False):
    revision = "1" * 40
    source = {
        "id": "fixture-written-record",
        "organisation": "Fixture institution",
        "title": "Fixture record",
        "url": f"https://example.invalid/{revision}/written",
        "language": "en",
        "access": "read",
        "scope": "historical-text",
        "revision": revision,
        "contentDigest": "2" * 64,
        "permission": "cite-only",
    }
    entities = [
        {"id": id, "kind": kind, "names": {"en": [name]}, "dates": None}
        for id, kind, name in [
            ("fixture-period", "period", "Fixture period"),
            ("fixture-elsewhere", "period", "Other period"),
            ("fixture-place", "place", "Fixture place"),
            ("fixture-material", "material", "Fixture material"),
        ]
    ]
    c = {
        "id": "case-a",
        "subject": "fixture-period",
        "object": "fixture-elsewhere",
        "relation": "historical-context",
        "place": "fixture-place",
        "medium": "fixture-material",
        "date": {"start": 1500, "end": 1550, "approximate": True},
        "note": "A synthetic report concerns an arrangement of objects.",
        "spans": [{"source": source["id"], "locator": "Fixture section 4"}],
        "author": "fixture-author",
        "context": "context-sensitive" if sensitive else "ordinary",
        "exclusiveGroup": "fixture-origin",
    }
    args = {"sources": [source], "entities": entities, "claims": [c], "reviews": []}
    if review:
        digest = Graph(**args).digest(c["id"])
        args["reviews"].append(
            {
                "claim": c["id"],
                "reviewer": "fixture-reader",
                "digest": digest,
                "verdict": "approve",
            }
        )
    return args


class HistoryTests(unittest.TestCase):
    def test_public_graph_withholds_independent_facts_but_serves_citations(self):
        graph = Graph.load()
        self.assertGreaterEqual(len(graph.claims), 36)
        self.assertEqual(graph.query("Monet")["outcome"], "abstain")
        result = graph.query("Poplars on the Epte", mode="research", language="es")
        self.assertTrue(all(x["status"] == "source-checked" for x in result["records"]))
        self.assertTrue(
            all(
                x["assetPermission"] == "none" and x["citations"]
                for x in result["records"]
            )
        )
        self.assertIn("Álamos", result["records"][0]["label"])
        self.assertEqual(graph.resolve("Modernismo"), ("art-nouveau", "modernism"))
        self.assertEqual(graph.resolve("Peinture impossible"), ())
        self.assertEqual(graph.resolve("Arte óptico"), ("optical-art",))
        self.assertEqual(graph.resolve("Impressionnisme"), ("impressionism",))
        self.assertEqual(graph.resolve("手卷"), ("handscroll-window",))
        self.assertEqual(
            graph.query("handscroll", mode="research")["records"][0]["status"],
            "candidate",
        )

    def test_contrastive_geographic_medium_date_and_role_queries(self):
        graph = Graph.load()
        tests = [
            ("kente", "ghana", "textile", 1930, "object-technique", True),
            ("kente", "java", "textile", 1930, "object-technique", False),
            ("sarong", "java", "textile", 1850, "object-technique", True),
            ("sarong", "india", "textile", 1850, "object-technique", False),
            ("fragment", "india", "textile", 1750, "object-technique", True),
            ("fragment", "china", "porcelain", 1750, "object-technique", False),
            ("Blaze", None, "paper", 1964, "catalogue-classification", True),
            ("Blaze", None, "metal", 1964, "catalogue-classification", False),
            ("Poplars", None, "paint", 1891, "object-date", True),
            ("Poplars", None, "paint", 1913, "object-date", False),
            ("Boccioni", None, "metal", None, "object-date", True),
            ("Boccioni", None, "metal", 1972, "object-date", False),
            ("Rain Storm", None, "paper", None, "object-date", True),
            ("Rain Storm", None, "paper", 1831, "object-date", False),
            ("De Stijl", "jerusalem", "paper", 1977, "object-date", True),
            ("De Stijl", "jerusalem", "paper", 1925, "object-date", False),
            ("Trellis", None, "paper", 1931, "object-technique", True),
            ("Trellis", None, "paper", 1882, "object-technique", False),
            ("proportion", "roman-world", "stone", None, "historical-context", True),
            ("proportion", "ghana", "stone", None, "historical-context", False),
            ("cubism", None, None, None, "documented-influence", False),
            ("viewpoint", None, None, None, "comparison", True),
            ("Blake", None, "paper", 1800, "work-credit", True),
            ("Blake", None, "paper", 1825, "work-credit", False),
        ]
        for text, place, medium, date, relation, valid in tests:
            with self.subTest(
                text=text, place=place, medium=medium, date=date, relation=relation
            ):
                result = graph.query(
                    text,
                    place=place,
                    medium=medium,
                    date=date,
                    relation=relation,
                    mode="research",
                )
                self.assertEqual(result["outcome"], "found" if valid else "abstain")
        candidates = graph.query("Rococo", mode="research")
        self.assertTrue(any(r["status"] == "candidate" for r in candidates["records"]))

    def test_review_digest_conflict_source_withdrawal_and_author_check(self):
        fixture = case_graph(review=True)
        graph = Graph(**fixture)
        self.assertEqual(graph.state("case-a"), "approved")
        self.assertEqual(graph.query("Fixture", date=1530)["outcome"], "found")
        self.assertEqual(graph.query("Fixture", date=1490)["outcome"], "abstain")
        self.assertTrue(graph.query("Fixture")["records"][0]["date"]["approximate"])
        changed = copy.deepcopy(fixture)
        changed["sources"][0]["contentDigest"] = "3" * 64
        self.assertEqual(Graph(**changed).state("case-a"), "source-checked")
        changed = copy.deepcopy(fixture)
        changed["claims"].append(
            dict(
                changed["claims"][0],
                id="case-variant",
                date={"start": 1600, "end": 1650, "approximate": True},
            )
        )
        self.assertEqual(Graph(**changed).state("case-a"), "disputed")
        changed = copy.deepcopy(fixture)
        changed["reviews"][0]["reviewer"] = "fixture-author"
        with self.assertRaisesRegex(HistoryRefusal, "review_not_independent"):
            Graph(**changed)
        graph.withdraw("fixture-written-record")
        self.assertEqual(graph.query("Fixture", mode="research")["outcome"], "abstain")
        self.assertEqual(
            Graph(**fixture, withdrawals=graph.withdrawals()).state("case-a"),
            "withdrawn",
        )

    def test_context_requires_a_separate_reviewer_and_exact_scope(self):
        fixture = case_graph(True, True)
        graph = Graph(**fixture)
        self.assertEqual(graph.state("case-a"), "source-checked")
        fixture["reviews"].append(
            {
                "claim": "case-a",
                "reviewer": "fixture-context-reader",
                "digest": graph.digest("case-a"),
                "verdict": "context-approve",
            }
        )
        self.assertEqual(Graph(**fixture).state("case-a"), "approved")
        fixture["sources"][0]["permission"] = "restricted"
        self.assertEqual(Graph(**fixture).state("case-a"), "withdrawn")
        with tempfile.TemporaryDirectory() as folder:
            p = Path(folder) / "duplicate.json"
            p.write_text('{"same":1,"same":2}')
            with self.assertRaisesRegex(HistoryRefusal, "duplicate_field"):
                read_json(p)

    def test_source_withdrawal_breaks_a_dossier_link(self):
        graph = Graph.load()
        cases = audit(graph)
        self.assertGreaterEqual(len(cases), 24)
        self.assertTrue(all(not case["historicalGenerationEligible"] for case in cases))
        self.assertIn("asante-assembly", {case["case"] for case in cases})
        trace = studio.reference_trace(graph)["neutral-assembly"]
        self.assertIn(
            "ghana-prestige-cloth-technique",
            {ref["claim"] for ref in trace["references"]},
        )
        affected = graph.withdraw("cooper-asante-1")
        self.assertEqual(len(affected), 3)
        self.assertNotIn("asante-assembly", {case["case"] for case in audit(graph)})
        trace = studio.reference_trace(graph)["neutral-assembly"]
        self.assertNotIn(
            "ghana-prestige-cloth-technique",
            {ref["claim"] for ref in trace["references"]},
        )
        self.assertEqual(
            studio.reference_trace(graph, False)["neutral-assembly"]["references"], []
        )


class StudioTests(unittest.TestCase):
    def test_planner_locks_and_ablation(self):
        baseline = form_grammar.original("axial")
        for key, operator in form_grammar.OPERATORS.items():
            value = dict(baseline.controls)[key]
            alternatives = [operator.minimum, operator.maximum]
            other = next(a for a in alternatives if a != value)
            if key == "grid":
                other = 3
            candidate = form_grammar.original("axial", **{key: other})
            self.assertNotEqual(
                form_grammar.diagram(baseline), form_grammar.diagram(candidate), key
            )
            metrics = form_grammar.metrics(candidate)
            self.assertNotEqual(
                metrics[operator.metric],
                form_grammar.metrics(baseline)[operator.metric],
            )
        request = {
            "version": 1,
            "profile": "axial",
            "context": "contemporary",
            "requested": {"axis": 5},
            "required": {},
            "locks": {"axis": 0},
            "bindings": {},
            "subject": "courtyard-marker",
        }
        with self.assertRaisesRegex(form_grammar.Refusal, "protected_control_conflict"):
            form_grammar.plan(request)
        request.update(
            requested={},
            bindings={"proportion": "vitruvius-temple-proportion"},
            context="historical-study",
        )
        with self.assertRaisesRegex(form_grammar.Refusal, "observation_not_eligible"):
            form_grammar.plan(request, Graph.load())
        request["bindings"] = {"axis": "vitruvius-temple-proportion"}
        with self.assertRaisesRegex(
            form_grammar.Refusal, "observation_operator_mismatch"
        ):
            form_grammar.plan(request, Graph.load())

    def test_viewpoint_overlap_depth_and_locality(self):
        oracle = (230, 155)
        projected = [viewpoints.project(2.2, 0, z, horizon=155) for z in (2, 4, 8)]
        ratio = (projected[0][1] - oracle[1]) / (projected[0][0] - oracle[0])
        self.assertTrue(
            all(
                math.isclose((y - oracle[1]) / (x - oracle[0]), ratio)
                for x, y in projected
            )
        )
        with self.assertRaisesRegex(form_grammar.Refusal, "behind_camera"):
            viewpoints.project(0, 0, -1)
        p0 = viewpoints.perspective(viewpoints.HELD_OUT, horizon=135)
        p1 = viewpoints.perspective(viewpoints.HELD_OUT, horizon=170)
        self.assertEqual([x.id for x in p0], [x.id for x in p1])
        self.assertEqual(p0, viewpoints.perspective(viewpoints.HELD_OUT, horizon=135))
        faces = [p.layer for p in p0 if p.id.endswith("-face")]
        self.assertEqual(faces[0], "far-post")
        self.assertNotEqual(
            viewpoints.reveal(progress=0.1),
            viewpoints.reveal(progress=0.1, reverse=True),
        )
        self.assertEqual(
            viewpoints.reveal(progress=0.2, pace=2), viewpoints.reveal(progress=0.4)
        )
        multi = viewpoints.composite(viewpoints.HELD_OUT, cameras=3)
        self.assertEqual(sum(p.layer == "gate" for p in multi), 3)
        self.assertEqual(len(set(p.coordinates for p in multi if p.layer == "gate")), 3)

    def test_structural_design_and_legibility_keep_copy_palette(self):
        layouts = []
        for profile in design_studies.PROFILES:
            poster = design_studies.poster(profile)
            copy = tuple(p.text for p in poster if p.shape == "label")
            self.assertEqual(
                copy,
                (
                    design_studies.COPY[1],
                    design_studies.COPY[0],
                    design_studies.COPY[2],
                ),
            )
            self.assertTrue(
                all(
                    p.coordinates[0] >= 32 and p.coordinates[1] < 420
                    for p in poster
                    if p.shape == "label"
                )
            )
            layouts.append(
                tuple((p.shape, p.coordinates) for p in poster if p.layer == "module")
            )
            lines = design_studies.folded_object(profile).splitlines()
            faces = [part for part in lines if part.startswith("f ")]
            edges = {}
            for face in faces:
                vertices = face.split()[1:]
                for a, b in zip(vertices, vertices[1:] + vertices[:1]):
                    edge = tuple(sorted((a, b)))
                    edges[edge] = edges.get(edge, 0) + 1
            self.assertTrue(all(v == 2 for v in edges.values()))
            tile = design_studies.repeat_tile(profile)
            self.assertTrue(
                all(
                    p.coordinates[0] == 0 and p.coordinates[2] == 192
                    for p in tile
                    if p.id.startswith("seam-h-")
                )
            )
        self.assertEqual(len(set(layouts)), 6)
        with self.assertRaisesRegex(form_grammar.Refusal, "font_outlines_unapproved"):
            design_studies.poster("editorial-grid", font="remote-outline")

    def test_neutral_assembly_fails_missing_crossing_and_bad_seams(self):
        plan = craft_studies.weave()
        self.assertEqual(craft_studies.verify(plan)["crossings"], 48)
        with self.assertRaisesRegex(form_grammar.Refusal, "crossing_geometry"):
            craft_studies.verify(replace(plan, lines=plan.lines[:-1]))
        strip = plan.lines[0]
        x, y, u, v = strip.coordinates
        rotated = replace(strip, coordinates=(y, x, v, u))
        with self.assertRaisesRegex(form_grammar.Refusal, "seam_discontinuity"):
            craft_studies.verify(replace(plan, lines=(rotated,) + plan.lines[1:]))
        with self.assertRaisesRegex(form_grammar.Refusal, "repeat_parity"):
            craft_studies.weave(warp=7)
        with self.assertRaisesRegex(form_grammar.Refusal, "contextual_motif"):
            craft_studies.weave(motif="named-ceremonial-motif")

    def test_static_optical_motion_and_output_bundle(self):
        signatures = {
            tuple((p.shape, p.coordinates) for p in abstraction.plan(mode))
            for mode in abstraction.MODES
        }
        self.assertEqual(len(signatures), 6)
        self.assertEqual(
            abstraction.plan("optical", sample=0, reduced=False),
            abstraction.plan("optical", sample=144, reduced=False),
        )
        self.assertNotEqual(
            abstraction.plan("kinetic", sample=0, reduced=False),
            abstraction.plan("kinetic", sample=144, reduced=False),
        )
        self.assertEqual(
            abstraction.plan("kinetic", sample=0),
            abstraction.plan("kinetic", sample=144),
        )
        self.assertEqual(
            abstraction.assessment("optical", 6)["accessibilityReview"], "required"
        )
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "studies"
            receipt = studio.produce(output)
            self.assertEqual(receipt["approvedHistoricalCases"], 0)
            for name in receipt["sha256"]:
                self.assertTrue((output / name).is_file())
                if name.endswith(".svg"):
                    root = ElementTree.parse(output / name).getroot()
                    self.assertTrue(root.get("viewBox"))
                    self.assertFalse(
                        any(
                            "href" in attr
                            for element in root.iter()
                            for attr in element.attrib
                        )
                    )


class RetrievalTests(unittest.TestCase):
    def test_frozen_query_metrics_and_unsupported_queries(self):
        score = studio.score()["scores"]
        self.assertGreaterEqual(score["hybrid"]["top3"], 32)
        self.assertGreaterEqual(score["hybrid"]["top3"], score["lexical"]["top3"])
        full = frozenset({"seed", "field", "rules", "points", "shape", "motion"})
        for text in [
            "portrait of an architect",
            "borrow a recording",
            "query a live feed",
            "certificate for construction",
            "download a specific painting",
            "audio recognition",
            "medical diagnosis",
            "plan retirement",
            "court document paraphrase",
            "compile for an unsupported language",
        ]:
            self.assertEqual(
                techniques.rank(
                    text, "canvas", full, 500, admitted=frozenset(techniques.CARDS)
                )["outcome"],
                "abstain",
            )
        self.assertEqual(
            techniques.rank(
                "a moving swarm", "svg", full, 500, admitted=frozenset({"agents"})
            )["outcome"],
            "abstain",
        )
        self.assertEqual(
            techniques.rank(
                "a moving swarm", "canvas", full, 20, admitted=frozenset({"agents"})
            )["outcome"],
            "abstain",
        )
        self.assertEqual(
            techniques.rank("a moving swarm", "canvas", full, 500)["outcome"], "abstain"
        )
        self.assertEqual(
            techniques.rank(
                "a moving swarm",
                "canvas",
                full,
                500,
                admitted=frozenset({"agents"}),
                withdrawn=frozenset({"agents"}),
            )["outcome"],
            "abstain",
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
