from dataclasses import replace
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from corpus import (
    Access,
    export,
    manifest,
    materialize,
    read_materialized_preview,
    Refusal,
    records,
    Review,
    seal,
    validate,
)
from programs import METHODS, geometry, program, replay


class CorpusTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.records = records()
        cls.base = manifest(cls.records)

    def test_repeat_build_and_actual_rendered_defect_repair(self):
        self.assertEqual(len(self.records), 48)
        self.assertEqual(set(self.base["domains"]), set(METHODS))
        self.assertEqual(self.base, manifest(tuple(reversed(self.records))))
        for start in range(0, len(self.records), 3):
            healthy, broken, repaired = self.records[start : start + 3]
            self.assertEqual(healthy.geometry, repaired.geometry)
            self.assertNotEqual(broken.render_digest, repaired.render_digest)
            self.assertEqual(healthy.render_digest, repaired.render_digest)
            self.assertEqual(broken.geometry[1:], repaired.geometry[1:])
            self.assertEqual(broken.clock, repaired.clock)
            self.assertEqual(repaired.labels["patch"]["to"], repaired.geometry[0])
            self.assertEqual(
                {
                    self.base["assignments"][row.id]["group"]
                    for row in (healthy, broken, repaired)
                },
                {self.base["assignments"][healthy.id]["group"]},
            )

    def test_generated_python_and_javascript_execute_with_editable_control(self):
        for method in METHODS:
            scene = geometry(method, 16)
            for runtime, language, flags in (
                (sys.executable, "python3", ["-B", "-"]),
                ("node", "javascript", ["--input-type=module", "-"]),
            ):
                with self.subTest(method=method, language=language):
                    source = program(scene, language, scale=0.75, frames=60)
                    process = subprocess.run(
                        [runtime, *flags],
                        input=source,
                        text=True,
                        capture_output=True,
                        timeout=10,
                        check=True,
                    )
                    self.assertEqual(
                        json.loads(process.stdout), replay(scene, 0.75, 60)
                    )

    def test_partition_leakage_and_untrusted_corrupt_manifests(self):
        healthy, broken, repaired = self.records[:3]
        with self.assertRaisesRegex(Refusal, "partition_leakage"):
            manifest(
                (healthy, broken, repaired),
                {healthy.id: "evaluation", repaired.id: "development"},
            )
        with self.assertRaisesRegex(Refusal, "contradictory_lineage"):
            manifest((healthy, replace(broken, seed=broken.seed + 1)))
        with self.assertRaisesRegex(Refusal, "training_disabled"):
            manifest((healthy,), {healthy.id: "future-training"})
        with self.assertRaisesRegex(Refusal, "purpose_contract"):
            validate(replace(healthy, permissions=()))
        with self.assertRaisesRegex(Refusal, "renderer_unavailable"):
            validate(healthy, frozenset())
        with self.assertRaisesRegex(Refusal, "render_integrity"):
            validate(replace(healthy, render_digest="wrong"))
        forged = {**self.base, "version": "another"}
        current = lambda: Access(1, self.base["digest"], lambda *_: True)
        with self.assertRaisesRegex(Refusal, "split_integrity"):
            export(self.records, forged, "index", "writer", current)
        forged = {k: v for k, v in self.base.items() if k != "digest"}
        forged["potentialDuplicates"] = -1
        forged["digest"] = seal(forged)
        with self.assertRaisesRegex(Refusal, "split_not_current"):
            export(self.records, forged, "index", "writer", current)

    def test_evaluator_label_authorization_and_scope(self):
        case = self.records[0]
        chosen = (case,)
        split = manifest(chosen, {case.id: "evaluation"})
        review = Review(
            case.id, split["records"][case.id], "synthetic-reviewer", "judge-fixture/1"
        )
        current = lambda: Access(
            1, split["digest"], lambda *_: True, lambda decision: decision == review
        )
        self.assertEqual(
            export(chosen, split, "index", "writer", current)["records"], []
        )
        with self.assertRaisesRegex(Refusal, "evaluation_label_unreviewed"):
            export(chosen, split, "evaluate", "evaluator", current)
        with self.assertRaisesRegex(Refusal, "evaluation_label_unreviewed"):
            export(
                chosen,
                split,
                "evaluate",
                "evaluator",
                current,
                [replace(review, reviewer=case.author)],
            )
        evaluator = export(chosen, split, "evaluate", "evaluator", current, [review])
        self.assertIn("privateLabel", evaluator["records"][0])
        self.assertFalse(evaluator["privateHoldout"])
        with self.assertRaisesRegex(Refusal, "export_purpose"):
            export(chosen, split, "training", "evaluator", current, [review])

    def test_writer_export_omits_labels_and_reapplies_withdrawals_after_restart(self):
        selected = self.records[:3]
        split = manifest(selected)
        denied = set()
        epoch = 0

        def current():
            return Access(
                epoch,
                split["digest"],
                lambda record, decision: record.source_revision not in denied
                and decision.allowed,
            )

        writer = export(selected, split, "index", "writer", current)
        self.assertEqual(len(writer["records"]), 3)
        for row in writer["records"]:
            self.assertEqual(
                set(row),
                {
                    "id",
                    "brief",
                    "briefRevision",
                    "language",
                    "target",
                    "program",
                    "programDigest",
                    "renderer",
                    "renderDigest",
                    "geometry",
                    "clock",
                    "frameRegion",
                    "source",
                    "evidenceClass",
                },
            )
        with tempfile.TemporaryDirectory() as work:
            folder = Path(work) / "original"
            materialize(selected, split, current, folder)
            self.assertTrue(
                all(
                    (folder / row.id / "preview.svg").read_text().endswith("</svg>\n")
                    for row in selected
                )
            )
        denied.add(selected[0].source_revision)
        epoch += 1
        self.assertEqual(
            export(
                tuple(selected),
                json.loads(json.dumps(split)),
                "index",
                "writer",
                current,
            )["records"],
            [],
        )

    def test_retrieval_cannot_materialize_and_revocation_during_render_unpublishes(
        self,
    ):
        selected = self.records[:1]
        split = manifest(selected)

        def access(purposes, epoch=1):
            return Access(
                epoch, split["digest"], lambda _record, grant: grant.purpose in purposes
            )

        with tempfile.TemporaryDirectory() as work:
            folder = Path(work) / "original"
            with self.assertRaisesRegex(Refusal, "materialization_scope"):
                materialize(selected, split, lambda: access({"index"}), folder)
            self.assertFalse(folder.exists())
            purposes = {"index", "display", "transform", "store"}
            epochs = iter([1, 1, 1, 2])
            with self.assertRaisesRegex(Refusal, "authority_changed"):
                materialize(
                    selected, split, lambda: access(purposes, next(epochs)), folder
                )
            self.assertFalse(folder.exists())
            self.assertEqual(list(Path(work).iterdir()), [])

    def test_old_materialized_preview_stays_inaccessible_after_withdrawal(self):
        record = self.records[0]
        split = manifest((record,))
        allowed = True

        def current():
            return Access(1 if allowed else 2, split["digest"], lambda *_: allowed)

        with tempfile.TemporaryDirectory() as work:
            folder = Path(work) / "old-export"
            materialize((record,), split, current, folder)
            self.assertIn(
                b"<svg", read_materialized_preview(folder, record, split, current)
            )
            preview = folder / record.id / "preview.svg"
            preview.write_bytes(b"synthetic stale bytes")
            with self.assertRaisesRegex(Refusal, "materialized_preview_integrity"):
                read_materialized_preview(folder, record, split, current)
            allowed = False
            preview.unlink()  # A denied request has no reason to open the old artifact.
            for _ in range(2):
                self.assertIsNone(
                    read_materialized_preview(folder, record, split, current)
                )

    def test_late_writeback_does_not_publish_a_stale_epoch(self):
        selected = self.records[:3]
        split = manifest(selected)
        epochs = iter([1, 2])
        with self.assertRaisesRegex(Refusal, "authority_changed"):
            export(
                selected,
                split,
                "index",
                "writer",
                lambda: Access(next(epochs), split["digest"], lambda *_: True),
            )


if __name__ == "__main__":
    unittest.main()
