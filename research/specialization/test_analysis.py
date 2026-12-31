from dataclasses import replace
import unittest

from analysis import ARMS, ExperimentProposal, Outcome, RunIdentity, Sample, Study, analyze, validate_proposal

IDENTITY = RunIdentity("a" * 64, seed=3, context_limit=4096, latency_budget_ms=500,
                       partition_digest="1"*64, evaluator_digest="2"*64, runtime_digest="3"*64,
                       tokenizer_digest="4"*64, arm_plan_digest="5"*64)
STUDY = Study(IDENTITY, "base", "retrieval_tools", min_gain=0.1, min_groups=2, evidence_class="synthetic")


def fixture(gain=0.2):
    samples = tuple(
        Sample(str(i), split, f"project-{i}", f"family-{i}", f"lineage-{i}", f"{i:064x}",
               f"{100+i:064x}", i, "eligible")
        for i, split in enumerate(("train", "validation", "test", "test", "test"))
    )
    outcomes = tuple(
        Outcome(sample.id, arm, IDENTITY, 0.5 + (gain if arm == "retrieval_tools" else 0),
                True, False, False, 100, 8_000, None)
        for sample in samples if sample.split == "test" for arm in ARMS
    )
    return samples, outcomes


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
        samples, outcomes = fixture()
        observed = replace(STUDY, evidence_class="observed")
        self.assertEqual(analyze(observed, samples, outcomes)["decision"], "insufficient-evidence")
        self.assertEqual(
            analyze(observed, samples, outcomes, lambda *_: True)["decision"], "request-experiment"
        )
        result = analyze(observed, samples, (*outcomes[:-1], replace(outcomes[-1], critical_failure=True)))
        self.assertEqual(result["decision"], "keep-baseline")
        tiny = replace(observed, min_groups=4)
        self.assertEqual(analyze(tiny, samples, outcomes)["decision"], "insufficient-evidence")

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
        samples, outcomes = fixture()
        identity = replace(IDENTITY, evaluator_digest=None)
        study = replace(STUDY, identity=identity, evidence_class="observed")
        rows = tuple(replace(row, run=identity) for row in outcomes)
        self.assertEqual(analyze(study, samples, rows, lambda *_: True)["decision"],
                         "insufficient-evidence")
