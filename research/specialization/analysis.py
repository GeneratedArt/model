"""Offline evaluation planning and paired specialization analysis. No training entry point."""

from collections import defaultdict
from collections.abc import Callable
from dataclasses import dataclass
import math
from random import Random
from statistics import fmean
from typing import Literal

ARMS = ("template", "base", "retrieval", "tools", "retrieval_tools")
OPTIONAL_ARMS = ("prompt_specialized", "approved_adapter")
PARTITIONS = ("train", "validation", "test")


@dataclass(frozen=True)
class Sample:
    id: str
    split: Literal["train", "validation", "test"]
    project: str
    algorithm: str
    lineage: str
    normalized_code_digest: str
    render_fingerprint: str
    collected_at: int
    rights: Literal["eligible", "evaluation_only", "withdrawn", "unknown"]


@dataclass(frozen=True)
class RunIdentity:
    base_digest: str
    seed: int
    context_limit: int
    latency_budget_ms: int
    partition_digest: str | None = None
    evaluator_digest: str | None = None
    runtime_digest: str | None = None
    tokenizer_digest: str | None = None
    arm_plan_digest: str | None = None
    adapter_digest: str | None = None


@dataclass(frozen=True)
class Outcome:
    sample_id: str
    arm: str
    run: RunIdentity
    score: float
    accepted: bool
    abstained: bool
    critical_failure: bool
    latency_ms: int
    peak_bytes: int | None
    cost_micros: int | None


@dataclass(frozen=True)
class Study:
    identity: RunIdentity
    incumbent: str
    candidate: str
    min_gain: float
    min_groups: int
    evidence_class: Literal["synthetic", "observed"]
    optional_arms: tuple[str, ...] = ()


@dataclass(frozen=True)
class ExperimentProposal:
    method: Literal["lora", "distillation"]
    base_digest: str
    eligible_samples: tuple[str, ...]
    objective: str
    target_layers: tuple[str, ...]
    peak_memory_estimate: int
    checkpoint_policy: Literal["local-ephemeral", "local-approved"]
    rollback_base_digest: str


def _digest(value: str | None) -> bool:
    return isinstance(value, str) and len(value) == 64 and all(char in "0123456789abcdef" for char in value)


def validate_splits(samples: tuple[Sample, ...]) -> None:
    seen: set[str] = set()
    dimensions: dict[tuple[str, str], str] = {}
    times: dict[str, list[int]] = defaultdict(list)
    for sample in samples:
        if sample.id in seen or sample.split not in PARTITIONS:
            raise ValueError("invalid_partition")
        seen.add(sample.id)
        if sample.rights not in ("eligible", "evaluation_only") or (
            sample.split == "train" and sample.rights != "eligible"
        ):
            raise ValueError("ineligible_sample")
        if not _digest(sample.normalized_code_digest) or not _digest(sample.render_fingerprint):
            raise ValueError("missing_similarity_evidence")
        for field in ("project", "algorithm", "lineage", "normalized_code_digest", "render_fingerprint"):
            value = getattr(sample, field)
            if not value:
                raise ValueError("missing_partition_provenance")
            key = field, value
            if dimensions.setdefault(key, sample.split) != sample.split:
                raise ValueError("partition_overlap")
        times[sample.split].append(sample.collected_at)
    if any(not times[partition] for partition in PARTITIONS):
        raise ValueError("empty_partition")
    if any(max(times[left]) >= min(times[right]) for left, right in zip(PARTITIONS, PARTITIONS[1:])):
        raise ValueError("temporal_overlap")


def validate_proposal(proposal: ExperimentProposal, study: Study, samples: tuple[Sample, ...]) -> None:
    validate_splits(samples)
    eligible = {sample.id for sample in samples if sample.split == "train"}
    if (
        proposal.method not in ("lora", "distillation")
        or not _digest(study.identity.base_digest)
        or proposal.base_digest != study.identity.base_digest
        or proposal.rollback_base_digest != proposal.base_digest
        or not proposal.eligible_samples
        or len(set(proposal.eligible_samples)) != len(proposal.eligible_samples)
        or not eligible.issuperset(proposal.eligible_samples)
        or not proposal.objective
        or (proposal.method == "lora" and not proposal.target_layers)
        or type(proposal.peak_memory_estimate) is not int
        or proposal.peak_memory_estimate <= 0
        or proposal.checkpoint_policy not in ("local-ephemeral", "local-approved")
    ):
        raise ValueError("invalid_experiment_proposal")


def _summary(rows: list[Outcome]) -> dict[str, int | float | None]:
    accepted = sum(row.accepted for row in rows)
    costs = [row.cost_micros for row in rows if row.cost_micros is not None]
    peaks = [row.peak_bytes for row in rows if row.peak_bytes is not None]
    latencies = sorted(row.latency_ms for row in rows)
    return {
        "mean_score": fmean(row.score for row in rows),
        "accepted": accepted,
        "abstentions": sum(row.abstained for row in rows),
        "critical_failures": sum(row.critical_failure for row in rows),
        "latency_p50_ms": latencies[math.ceil(0.5 * len(latencies)) - 1],
        "latency_p95_ms": latencies[math.ceil(0.95 * len(latencies)) - 1],
        "peak_bytes": max(peaks) if len(peaks) == len(rows) else None,
        "cost_per_accepted_micros": sum(costs) / accepted if accepted and len(costs) == len(rows) else None,
    }


def analyze(
    study: Study,
    samples: tuple[Sample, ...],
    rows: tuple[Outcome, ...],
    independently_verified: Callable[[Study, tuple[Sample, ...], tuple[Outcome, ...]], bool] | None = None,
) -> dict:
    validate_splits(samples)
    additions = tuple(study.optional_arms)
    identity = study.identity
    arms = ARMS + additions
    if (
        not set(additions).issubset(OPTIONAL_ARMS)
        or len(set(additions)) != len(additions)
        or ("approved_adapter" in additions and (
            not _digest(identity.adapter_digest) or identity.adapter_digest == identity.base_digest
        ))
        or study.incumbent not in arms
        or study.candidate not in arms
        or study.incumbent == study.candidate
        or not 0 < study.min_gain <= 1
        or study.min_groups < 2
        or study.evidence_class not in ("synthetic", "observed")
        or not _digest(study.identity.base_digest)
        or study.identity.context_limit <= 0
        or study.identity.latency_budget_ms <= 0
    ):
        raise ValueError("invalid_study")

    test = {sample.id: sample for sample in samples if sample.split == "test"}
    paired: dict[tuple[str, str], Outcome] = {}
    for row in rows:
        key = row.sample_id, row.arm
        if key in paired or row.sample_id not in test or row.arm not in arms:
            raise ValueError("invalid_pair")
        if row.run != study.identity:
            raise ValueError("unmatched_run")
        if (
            type(row.score) not in (int, float)
            or not 0 <= row.score <= 1
            or any(type(flag) is not bool for flag in (row.accepted, row.abstained, row.critical_failure))
            or type(row.latency_ms) is not int
            or row.latency_ms < 0
            or (row.cost_micros is not None and (type(row.cost_micros) is not int or row.cost_micros < 0))
            or (row.peak_bytes is not None and (type(row.peak_bytes) is not int or row.peak_bytes < 0))
            or (row.accepted and row.abstained)
        ):
            raise ValueError("invalid_outcome")
        paired[key] = row
    if len(paired) != len(test) * len(arms):
        raise ValueError("incomplete_pairs")

    deltas: dict[str, list[float]] = defaultdict(list)
    by_arm = {arm: [paired[id_, arm] for id_ in sorted(test)] for arm in arms}
    for id_, sample in sorted(test.items()):
        delta = paired[id_, study.candidate].score - paired[id_, study.incumbent].score
        deltas[sample.lineage].append(delta)
    group_means = [fmean(values) for _, values in sorted(deltas.items())]
    interval = None
    if len(group_means) >= study.min_groups:
        random = Random(study.identity.seed)
        draws = sorted(fmean(random.choices(group_means, k=len(group_means))) for _ in range(1000))
        interval = [draws[25], draws[974]]

    candidate_rows = by_arm[study.candidate]
    if any(row.critical_failure or row.latency_ms > study.identity.latency_budget_ms for row in candidate_rows):
        decision = "keep-baseline"
    elif (
        interval is None
        or study.evidence_class == "synthetic"
        or not all(_digest(pin) for pin in (
            identity.partition_digest, identity.evaluator_digest, identity.runtime_digest,
            identity.tokenizer_digest, identity.arm_plan_digest,
        ))
        or independently_verified is None
        or independently_verified(study, samples, rows) is not True
    ):
        decision = "insufficient-evidence"
    elif interval[0] < study.min_gain:
        decision = "keep-baseline"
    else:
        decision = "request-experiment"

    group_failures = defaultdict(int)
    for row in candidate_rows:
        if not row.accepted or row.critical_failure:
            group_failures[test[row.sample_id].algorithm] += 1
    return {
        "evidence_class": study.evidence_class,
        "decision": decision,
        "groups": len(group_means),
        "mean_paired_gain": fmean(group_means),
        "bootstrap_95": interval,
        "arms": {arm: _summary(arm_rows) for arm, arm_rows in by_arm.items()},
        "subgroup_failures": dict(sorted(group_failures.items())),
    }
