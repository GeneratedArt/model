from dataclasses import replace
import json
from pathlib import Path
import unittest

from analysis import (
    ARMS, MIN_OBSERVED_GROUPS, ROLES, ExperimentProposal, Outcome, RunIdentity, Sample,
    Study, analyze, assess_proposal, validate_proposal,
)
from cli import load_study

IDENTITY = RunIdentity("a" * 64, seed=3, context_limit=4096, latency_budget_ms=500,
                       partition_digest="1"*64, evaluator_digest="2"*64, runtime_digest="3"*64,
                       tokenizer_digest="4"*64, arm_plan_digest="5"*64)
STUDY = Study(IDENTITY, "base", "retrieval_tools", min_gain=0.1, min_groups=2, evidence_class="synthetic")


def fixture(gain=0.2, groups=3, identity=IDENTITY, role=None):
    samples = tuple(
        Sample(str(i), split, f"project-{i}", f"family-{i}", f"lineage-{i}", f"{i:064x}",
               f"{100+i:064x}", i, "eligible", role)
        for i, split in enumerate(("train", "validation") + ("test",) * groups)
    )
    outcomes = tuple(
        Outcome(sample.id, arm, identity, 0.5 + (gain if arm == "retrieval_tools" else 0),
                True, False, False, 100, 8_000, None)
        for sample in samples if sample.split == "test" for arm in ARMS
    )
    return samples, outcomes


def exact_observed(role="shader-repair"):
    identity = replace(IDENTITY, rights_digest="6"*64, similarity_digest="7"*64,
                       peak_budget_bytes=16000, revision="7"*40)
    study = replace(STUDY, identity=identity, role=role, evidence_class="observed", target=0.8)
    samples, outcomes = fixture(groups=MIN_OBSERVED_GROUPS, identity=identity, role=role)
    return study, samples, outcomes


class Tests(unittest.TestCase):
    def test_synthetic_gain_and_null_compare_reproducibly(self):
        for gain in (0.2, 0):
            samples, outcomes = fixture(gain)
            result = analyze(STUDY, samples, outcomes)
            self.assertEqual(result, analyze(STUDY, samples, tuple(reversed(outcomes))))
            self.assertAlmostEqual(result["mean_paired_gain"], gain)
            self.assertEqual(result["decision"], "insufficient-evidence")
            self.assertIsNone(result["arms"]["base"]["cost_per_accepted_micros"])

    def test_rejects_leaked_revoked_evaluation_only_and_mismatched_cases(self):
        samples, outcomes = fixture()
        variants = (
            replace(samples[-1], normalized_code_digest=samples[0].normalized_code_digest),
            replace(samples[-1], render_fingerprint=samples[0].render_fingerprint),
            replace(samples[-1], lineage=samples[0].lineage),
            replace(samples[-1], rights="withdrawn"),
        )
        for variant in variants:
            with self.assertRaises(ValueError):
                analyze(STUDY, (*samples[:-1], variant), outcomes)
        with self.assertRaisesRegex(ValueError, "ineligible_sample"):
            analyze(STUDY, (replace(samples[0], rights="evaluation_only"), *samples[1:]), outcomes)
        with self.assertRaisesRegex(ValueError, "unmatched_run"):
            analyze(STUDY, samples, (*outcomes[:-1], replace(outcomes[-1], run=replace(IDENTITY, base_digest="b"*64))))

    def test_critical_failure_and_tiny_groups_block_upgrade(self):
        observed, samples, outcomes = exact_observed()
        self.assertEqual(analyze(observed, samples, outcomes)["decision"], "insufficient-evidence")
        self.assertEqual(
            analyze(observed, samples, outcomes, lambda *_: True)["decision"], "request-experiment"
        )
        result = analyze(observed, samples, (*outcomes[:-1], replace(
            outcomes[-1], critical_failure=True, accepted=False,
        )), lambda *_: True)
        self.assertEqual(result["decision"], "keep-baseline")
        self.assertEqual(result["experiment_basis"], "insufficient-evidence")
        tiny = replace(observed, min_groups=MIN_OBSERVED_GROUPS + 1)
        self.assertEqual(analyze(tiny, samples, outcomes)["decision"], "insufficient-evidence")

    def test_all_arms_are_compared_and_related_runs_are_one_group(self):
        study, samples, outcomes = exact_observed()
        related = (*samples[:-1], replace(samples[-1], project=samples[-2].project))
        result = analyze(study, related, outcomes, lambda *_: self.fail("underpowered cohort"))
        self.assertEqual(result["decision"], "insufficient-evidence")
        self.assertEqual(result["groups"], MIN_OBSERVED_GROUPS - 1)
        self.assertEqual(len(result["paired_comparisons"]), 10)
        pair = next(pair for pair in result["paired_comparisons"]
                    if pair["reference"] == "retrieval" and pair["comparison"] == "retrieval_tools")
        self.assertAlmostEqual(pair["mean_paired_gain"], 0.2)

    def test_acceptable_control_and_missing_measurements_preclude_experiment(self):
        study, samples, outcomes = exact_observed()
        met = analyze(replace(study, target=0.65), samples, outcomes, lambda *_: True)
        self.assertEqual(met["decision"], "keep-baseline")
        unknown = (*outcomes[:-1], replace(outcomes[-1], peak_bytes=None))
        self.assertEqual(analyze(study, samples, unknown, lambda *_: True)["decision"],
                         "insufficient-evidence")
        over = (*outcomes[:-1], replace(outcomes[-1], peak_bytes=20000))
        self.assertEqual(analyze(study, samples, over, lambda *_: True)["decision"],
                         "keep-baseline")

    def test_experiment_proposal_is_a_dry_validation_of_train_data(self):
        samples, _ = fixture()
        proposal = ExperimentProposal("lora", IDENTITY.base_digest, ("0",), "symbol accuracy",
                                      ("layer-1",), 1024, "local-ephemeral", IDENTITY.base_digest)
        validate_proposal(proposal, STUDY, samples)
        with self.assertRaisesRegex(ValueError, "invalid_experiment_proposal"):
            validate_proposal(replace(proposal, eligible_samples=("2",)), STUDY, samples)

    def test_matched_optional_prompt_and_prebuilt_adapter_arms(self):
        samples, outcomes = fixture()
        additions = ("prompt_specialized", "approved_adapter")
        identity = replace(IDENTITY, adapter_digest="c"*64)
        study = replace(STUDY, optional_arms=additions, candidate="approved_adapter", identity=identity)
        rows = tuple(replace(row, run=identity) for row in outcomes)
        rows += tuple(replace(row, arm=arm, score=0.9)
                      for arm in additions for row in rows if row.arm == "base")
        report = analyze(study, samples, rows)
        self.assertAlmostEqual(report["mean_paired_gain"], 0.4)
        self.assertEqual(report["decision"], "insufficient-evidence")
        with self.assertRaisesRegex(ValueError, "incomplete_pairs"):
            analyze(study, samples, rows[:-1])
        stale = replace(rows[-1], run=replace(identity, arm_plan_digest="0"*64))
        with self.assertRaisesRegex(ValueError, "unmatched_run"):
            analyze(study, samples, (*rows[:-1], stale))

    def test_unpinned_observed_input_cannot_trigger_an_experiment(self):
        observed, samples, outcomes = exact_observed()
        identity = replace(observed.identity, evaluator_digest=None)
        study = replace(observed, identity=identity)
        rows = tuple(replace(row, run=identity) for row in outcomes)
        self.assertEqual(analyze(study, samples, rows, lambda *_: True)["decision"],
                         "insufficient-evidence")

    def test_dry_estimates_for_lora_and_distillation(self):
        study, samples, rows = exact_observed()
        configs = json.loads((Path(__file__).parent / "fixtures/proposal-configurations.json").read_text())
        for data in configs.values():
            with self.subTest(data["method"]):
                proposal = ExperimentProposal(**{**data, "role": study.role})
                self.assertEqual(assess_proposal(proposal, study, samples, rows)["decision"],
                                 "insufficient-evidence")
                prepared = assess_proposal(proposal, study, samples, rows, lambda *_: True)
                self.assertEqual(prepared["decision"], "request-experiment")
                self.assertFalse(prepared["training_authorized"])
                with self.assertRaisesRegex(ValueError, "underestimated"):
                    assess_proposal(replace(proposal, peak_memory_estimate=1), study, samples, rows)
                with self.assertRaisesRegex(ValueError, "proposal"):
                    assess_proposal(replace(proposal, eligible_samples=("2",)), study, samples, rows)

    def test_role_charter_is_complete_and_the_v1_fixture_still_loads(self):
        folder = Path(__file__).parent / "fixtures"
        charter = json.loads((folder / "role-charter.json").read_text())
        self.assertEqual(set(charter["roles"]), set(ROLES))
        self.assertEqual(charter["minimumIndependentGroups"], MIN_OBSERVED_GROUPS)
        self.assertEqual(load_study(json.loads((folder / "synthetic.json").read_text()))["decision"],
                         "insufficient-evidence")
        for role, settings in charter["roles"].items():
            study, samples, rows = exact_observed(role)
            study = replace(study, metric=settings["metric"], min_gain=settings["minimumGain"],
                            target=settings["target"])
            self.assertEqual(analyze(study, samples, rows)["role"], role)
            with self.assertRaisesRegex(ValueError, "invalid_study"):
                analyze(study, samples[:-1] + (replace(samples[-1], role=None),), rows)
