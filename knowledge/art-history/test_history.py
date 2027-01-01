"""Audit expansion, chronology and the separation between fact, citation and asset reuse."""

import copy
from pathlib import Path
import sys
import unittest
from xml.etree import ElementTree

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "knowledge/art-history/src"), str(ROOT / "knowledge/period-methods")]
from art_history import Graph, Refusal, read_json
from dossier import audit
from workshop import worked_case


def records():
    folder = ROOT / "knowledge/art-history/fixtures"
    return {name: read_json(folder / (name + ".json"))
            for name in ("sources", "entities", "claims", "reviews")}


def approve(data, id):
    graph = Graph(**data)
    data["reviews"].append({"claim": id, "reviewer": "synthetic-reviewer",
                            "digest": graph.digest(id), "verdict": "approve"})


class TestArtHistory(unittest.TestCase):
    def test_pinned_fields_bound_to_their_subjects(self):
        data = records()
        original = next(row for row in data["claims"] if row["id"] == "computer-ink-plot-medium")
        fake = dict(original, id="other-work-medium", subject="gabo-standing-wave")
        data["claims"].append(fake)
        approve(data, fake["id"])
        self.assertEqual(Graph(**data).state(fake["id"]), "candidate")
        self.assertEqual(Graph.load().state(original["id"]), "source-checked")
        removed = copy.deepcopy(data)
        source = next(s for s in removed["sources"] if s["id"] == original["spans"][0]["source"])
        source.pop("recordSubject")
        with self.assertRaisesRegex(Refusal, "object_subject_required"):
            Graph(**removed, require_object_bindings=True)

    def test_source_dispute_cannot_promote_a_saved_claim_by_withdrawing_the_other(self):
        data = records()
        raw = next(c for c in data["claims"] if c["id"] == "computer-ink-plot-medium")
        source = next(s for s in data["sources"] if s["id"] == raw["spans"][0]["source"])
        data["sources"].append(dict(source, id="synthetic-alternate-source"))
        raw["exclusiveGroup"] = "medium-dispute"
        data["claims"].append(dict(raw, id="synthetic-conflict", object="digital",
                                   spans=[{"source": "synthetic-alternate-source", "locator": "$.medium"}]))
        approve(data, raw["id"])
        contested = Graph(**data)
        self.assertEqual(contested.state(raw["id"]), "disputed")
        contested.withdraw("synthetic-alternate-source")
        self.assertEqual(contested.state(raw["id"]), "disputed")
        self.assertEqual(contested.citations(contested.claims["synthetic-conflict"]), [])
        self.assertEqual(contested.request_use(raw["id"], "cite")["reason"], "disputed")

    def test_multilingual_resolution_and_contextual_chronology(self):
        graph = Graph.load()
        chinese = graph.query("想了解计算机墨水绘图的背景", language="zh", mode="research")
        self.assertIn("墨水绘图", [item["label"] for item in chinese["records"]])
        self.assertIn("early-computer-plotting", [item["object"] for item in chinese["records"]])
        french = graph.query("Fragment textile médiéval", language="fr", mode="research",
                             medium="textile", date=1110, date_end=1150, relation="object-date")
        row = next(item for item in french["records"] if item["id"] == "silk-embroidered-roundels-date")
        self.assertTrue(row["date"]["approximate"])
        self.assertEqual(row["label"], "Fragment textile médiéval")
        self.assertEqual(graph.query("Medieval Panorama", date=1120, mode="research",
                         relation="object-date")["outcome"], "abstain")
        self.assertEqual(graph.query("Medieval Panorama", date=1950, date_end=1960,
                         mode="research", relation="object-date")["outcome"], "found")
        self.assertEqual(graph.connections("Modernismo", mode="research")["outcome"], "ambiguous")
        walk = graph.connections("Construcción cinética", mode="research", depth=2, language="es")
        self.assertTrue(any(edge["relation"] == "work-credit" for edge in walk["edges"]))
        self.assertFalse(any(edge["relation"] == "documented-influence" for edge in walk["edges"]))
        self.assertEqual(graph.connections("Construcción cinética")["outcome"], "abstain")

    def test_citation_grant_never_licenses_an_image(self):
        data = records()
        claim = "web-audio-parameter-timing"
        approve(data, claim)
        graph = Graph(**data)
        self.assertEqual(graph.state(claim), "approved")
        result = graph.request_use(claim, "cite")
        self.assertEqual(result["outcome"], "eligible")
        self.assertEqual(result["citations"][0]["locator"], "#dfn-automation-event")
        self.assertTrue(result["citations"][0]["contentDigest"])
        for key in ("display", "image-study", "transform", "redistribute", "training"):
            self.assertEqual(graph.request_use(claim, key)["outcome"], "denied")
        self.assertFalse(any(item["historicalGenerationEligible"] for item in audit(graph)))
        graph.withdraw("w3c-web-audio-automation")
        self.assertEqual(graph.request_use(claim, "cite")["citations"], [])

    def test_original_exercises_mesh_the_controls_without_reconstructing_assets(self):
        graph = Graph.load()
        for case in ("twelfth-century-material", "kinetic-work-and-replica",
                     "computer-ink-method", "digital-identity-layout", "audiovisual-automation"):
            before, evidence = worked_case(graph, case, 3, 5)
            changed, after = worked_case(graph, case, 3, 7)
            r1, r2 = ElementTree.fromstring(before), ElementTree.fromstring(changed)
            self.assertEqual(ElementTree.tostring(r1.find("./{*}g[@id='before']")),
                             ElementTree.tostring(r2.find("./{*}g[@id='before']")))
            self.assertNotEqual(evidence["after"], after["after"])
            self.assertEqual(evidence["assetPermission"], "none")
            self.assertEqual(evidence["role"], "contemporary-interpretation")
            self.assertFalse(evidence["historicalReconstruction"])
            self.assertFalse(any(x.tag.endswith("image") for x in r1.iter()))
        graph.withdraw("cooper-computer-ink-plot")
        with self.assertRaisesRegex(Refusal, "workshop_source_unavailable"):
            worked_case(graph, "computer-ink-method")


if __name__ == "__main__":
    unittest.main(verbosity=2)
