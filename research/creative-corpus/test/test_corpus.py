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
    read_materialized_artifact,
    Refusal,
    records,
    Review,
    seal,
    validate,
)
from programs import METHODS, geometry, program, replay
from cohort_audit import CohortStamp, audit_boundaries, FIELDS


class CorpusTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.records = records()
        cls.base = manifest(cls.records)

    def test_repeat_build_and_actual_rendered_defect_repair(self):
        self.assertEqual(len(self.records), 54)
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
            manifest((healthy, replace(self.records[3], program_lineage=healthy.program_lineage)))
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
                    "licenseRef",
                    "method",
                    "algorithm",
                    "constraints",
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
            with self.assertRaisesRegex(Refusal, "materialized_artifact_integrity"):
                read_materialized_preview(folder, record, split, current)
            allowed = False
            preview.unlink()  # A denied request has no reason to open the old artifact.
            for _ in range(2):
                self.assertIsNone(
                    read_materialized_preview(folder, record, split, current)
                )
            restored = lambda: Access(3, split["digest"], lambda *_: True)
            self.assertIsNone(read_materialized_preview(folder, record, split, restored))

    def test_shader_triplets_pair_original_repair_and_cpu_evidence(self):
        rows = [record for record in self.records if record.language == "wgsl"]
        self.assertEqual(len(rows), 6)
        for start in range(0, len(rows), 3):
            healthy, defect, repair = rows[start:start + 3]
            self.assertEqual(healthy.program, repair.program)
            self.assertNotEqual(defect.program, repair.program)
            self.assertEqual(repair.parent_program, defect.program_digest)
            self.assertEqual(defect.geometry[1:], repair.geometry[1:])
            self.assertIn("@fragment", defect.program)
            self.assertEqual(repair.labels["visualFeedback"]["evidence"], "independent-cpu-geometry")
            self.assertIn("no shader execution evidence", repair.labels["declared_losses"])
            with self.assertRaisesRegex(Refusal, "fixture_oracle_mismatch"):
                validate(replace(repair, parent_program=repair.program_digest))

    def test_ambiguous_near_copy_groups_are_quarantined_from_evaluation(self):
        requested = {record.id: "evaluation" for record in self.records}
        split = manifest(self.records, requested)
        self.assertGreater(split["potentialDuplicates"], 0)
        self.assertGreater(split["partitionCounts"]["quarantine"], 0)
        self.assertGreater(split["partitionCounts"]["evaluation"], 0)

    def test_partition_temporal_project_and_frozen_similarity_checks(self):
        first = self.records[0]
        later = self.records[-3]
        # Use the known lexical split with full screening; in the chronological failure
        # only capture time moves.
        middle = self.records[18]
        self.assertNotEqual(first.project, middle.project)
        picked = (first, middle, later)
        assign = {middle.id: "validation", later.id: "evaluation"}
        frozen = manifest(picked, assign)
        self.assertEqual(list(frozen["captureWindows"]), ["development", "validation", "evaluation"])
        with self.assertRaisesRegex(Refusal, "chronological_leakage"):
            manifest((replace(first, captured_at=later.captured_at), middle, later), assign)
        with self.assertRaisesRegex(Refusal, "partition_leakage"):
            manifest((replace(middle, project=later.project), later), assign)
        with self.assertRaisesRegex(Refusal, "similarity_screening_required"):
            manifest(picked, assign, near=False)
        with self.assertRaisesRegex(Refusal, "private_holdout_unavailable"):
            manifest(picked, {later.id: "private-evaluation"})
        altered = replace(first, labels={**first.labels, "hiddenAnswer": "fixture canary"})
        with self.assertRaisesRegex(Refusal, "fixture_oracle_mismatch"):
            manifest((altered,))

    def test_evaluator_dataset_card_and_all_artifacts_follow_current_rights(self):
        case = self.records[-1]
        split = manifest((case,), {case.id: "evaluation"})
        review = Review(case.id, split["records"][case.id], "fixture-independent", "shader-oracle/1")
        current_review = True
        allowed_purposes = {"evaluate", "display", "transform", "store"}

        def access():
            return Access(3, split["digest"], lambda _, ref: ref.purpose in allowed_purposes,
                          lambda entry: current_review and entry == review)

        # The evaluator has no indexing grant and its outputs therefore remain unavailable
        # through the ordinary writer surface.
        self.assertEqual(export((case,), split, "index", "writer", access)["records"], [])
        output = export((case,), split, "evaluate", "evaluator", access, [review])
        card = output["card"]
        self.assertEqual(card["projectionDigest"], seal({k: v for k, v in output.items() if k != "card"}))
        self.assertEqual(card["digest"], seal({k: v for k, v in card.items() if k != "digest"}))
        self.assertFalse(card["privateHoldout"])
        self.assertEqual(card["training"], "disabled")
        schema = json.loads((Path(__file__).resolve().parents[1] / "schemas/dataset-card.v1.schema.json").read_bytes())
        self.assertEqual(set(schema["required"]), set(card))
        self.assertNotIn(case.id, json.dumps(card))
        options = {"role": "evaluator", "use": "evaluate", "reviews": [review]}
        with tempfile.TemporaryDirectory() as work:
            folder = Path(work) / "evaluation"
            materialize((case,), split, access, folder, **options)
            self.assertEqual(json.loads((folder / "dataset-card.json").read_bytes()), card)
            for name in ("record.json", "study.wgsl", "preview.svg", "reference.pgm"):
                self.assertIsNotNone(read_materialized_artifact(folder, case, split, access, name, **options))
                self.assertIsNone(read_materialized_artifact(folder, case, split, access, name))
            moved = folder / "moved-case"
            (folder / case.id).rename(moved)
            (folder / case.id).symlink_to(moved, target_is_directory=True)
            with self.assertRaisesRegex(Refusal, "materialized_artifact_unavailable"):
                read_materialized_artifact(folder, case, split, access, "study.wgsl", **options)
            allowed_purposes.remove("store")
            for name in ("record.json", "study.wgsl", "preview.svg", "reference.pgm"):
                self.assertIsNone(read_materialized_artifact(folder, case, split, access, name, **options))
            current_review = False
            with self.assertRaisesRegex(Refusal, "evaluation_label_unreviewed"):
                export((case,), split, "evaluate", "evaluator", access, [review])
            with self.assertRaisesRegex(Refusal, "export_purpose"):
                export((case,), split, "training", "evaluator", access, [review])

    def test_late_revocation_of_review_without_epoch_change(self):
        case = self.records[0]
        split = manifest((case,), {case.id: "validation"})
        review = Review(case.id, split["records"][case.id], "fixture-independent", "synthetic-score/1")
        verdicts = iter((True, False))
        access = lambda: Access(1, split["digest"], lambda *_: True, lambda _: next(verdicts))
        with self.assertRaisesRegex(Refusal, "authority_changed"):
            export((case,), split, "evaluate", "evaluator", access, [review], partition="validation")

    def test_metadata_only_boundary_audit_redacts_private_membership(self):
        def stamp(cohort, day, material="observed"):
            return CohortStamp(
                cohort, seal([cohort, "record"]),
                *(seal([cohort, name]) for name in FIELDS),
                f"2026-03-{day:02d}T00:00:00.000Z", material,
                seal("same-private-evaluator-namespace-v1"),
            )

        training = stamp("training", 1)
        validation = stamp("validation", 2)
        reserved = stamp("private-evaluation", 3)
        rows = (training, validation, reserved)
        result = audit_boundaries(rows, lambda: 5, lambda row, epoch: row in rows and epoch == 5)
        self.assertEqual(result["status"], "no_declared_overlap")
        self.assertFalse(result["trainingAuthorized"])
        self.assertFalse(result["qualificationAuthorized"])
        self.assertNotIn(reserved.record, json.dumps(result))
        collision = replace(reserved, project=training.project, structure=validation.structure,
                            captured_at=training.captured_at, evidence_class="synthetic")
        result = audit_boundaries((training, validation, collision), lambda: 5, lambda *_: True)
        self.assertEqual(result["reasons"], ["capture_time", "project", "structure", "synthetic_holdout"])
        mismatch = replace(reserved, comparison_basis=seal("different-normalization"))
        self.assertIn("comparison_basis", audit_boundaries(
            (training, validation, mismatch), lambda: 5, lambda *_: True)["reasons"])
        self.assertIn("missing_cohort", audit_boundaries(
            (training,), lambda: 5, lambda *_: True)["reasons"])
        with self.assertRaisesRegex(Refusal, "cohort_attestation_unavailable"):
            audit_boundaries(rows, lambda: 5, lambda row, _: row is not reserved)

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
