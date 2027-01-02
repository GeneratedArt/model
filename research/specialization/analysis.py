"""Offline evaluation planning and paired specialization analysis. No training entry point."""

from collections import defaultdict
from collections.abc import Callable
from dataclasses import dataclass
from itertools import combinations
import math
from random import Random
from statistics import fmean
from typing import Literal

ARMS = ("template", "base", "retrieval", "tools", "retrieval_tools")
OPTIONAL_ARMS = ("prompt_specialized", "approved_adapter")
PARTITIONS = ("train", "validation", "test")
ROLES = (
    "creative-coding", "shader-repair", "mathematical-art", "neural-fields",
    "procedural-growth", "visual-analysis", "engineering",
)
MIN_OBSERVED_GROUPS = 8
MAX_SAMPLES = 1024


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
    role: str | None = None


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
    peak_budget_bytes: int | None = None
    rights_digest: str | None = None
    similarity_digest: str | None = None
    revision: str | None = None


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
    role: str | None = None
    metric: Literal["score", "acceptance"] = "score"
    target: float | None = None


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
    role: str | None = None
    rank: int | None = None
    target_shapes: tuple[tuple[int, int], ...] = ()
    base_resident_bytes: int | None = None
    activation_budget_bytes: int | None = None
    teacher_digest: str | None = None
    student_digest: str | None = None
    student_trainable_parameters: int | None = None


def _digest(value: str | None) -> bool:
    return isinstance(value, str) and len(value) == 64 and all(char in "0123456789abcdef" for char in value)


def validate_splits(samples: tuple[Sample, ...]) -> None:
    if not 3 <= len(samples) <= MAX_SAMPLES:
        raise ValueError("invalid_partition_size")
    seen: set[str] = set()
    dimensions: dict[tuple[str, str], str] = {}
    times: dict[str, list[int]] = defaultdict(list)
    for sample in samples:
        if (
            not isinstance(sample.id, str) or not sample.id or sample.id in seen
            or sample.split not in PARTITIONS or type(sample.collected_at) is not int
            or (sample.role is not None and sample.role not in ROLES)
        ):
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
            if not isinstance(value, str) or not value:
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


def estimate_proposal_bytes(proposal: ExperimentProposal) -> int:
    """Budget BF16 parameters/gradients, FP32 master parameters and two Adam moments."""
    if not all(type(n) is int and n > 0 for n in (
        proposal.base_resident_bytes, proposal.activation_budget_bytes
    )):
        raise ValueError("invalid_experiment_memory")
    if proposal.method == "lora":
        if (
            type(proposal.rank) is not int or not 1 <= proposal.rank <= 256
            or not proposal.target_shapes or len(set(proposal.target_layers)) != len(proposal.target_layers)
            or len(proposal.target_shapes) != len(proposal.target_layers)
            or any(len(shape) != 2 or any(type(n) is not int or n < proposal.rank for n in shape)
                   for shape in proposal.target_shapes)
            or any(pin is not None for pin in (
                proposal.teacher_digest, proposal.student_digest, proposal.student_trainable_parameters
            ))
        ):
            raise ValueError("invalid_lora_configuration")
        parameters = proposal.rank * sum(sum(shape) for shape in proposal.target_shapes)
    elif proposal.method == "distillation":
        if (
            not _digest(proposal.teacher_digest) or proposal.teacher_digest != proposal.base_digest
            or not _digest(proposal.student_digest) or proposal.student_digest == proposal.teacher_digest
            or type(proposal.student_trainable_parameters) is not int
            or proposal.student_trainable_parameters <= 0
            or proposal.rank is not None or proposal.target_shapes or proposal.target_layers
        ):
            raise ValueError("invalid_distillation_configuration")
        parameters = proposal.student_trainable_parameters
    else:
        raise ValueError("invalid_experiment_method")
    return proposal.base_resident_bytes + proposal.activation_budget_bytes + 16 * parameters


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


def _groups(test: dict[str, Sample]) -> list[list[str]]:
    """Replicate groups join tasks sharing any registered project, algorithm or lineage."""
    parents = {id_: id_ for id_ in test}
    shared = {}

    def root(id_):
        while parents[id_] != id_:
            parents[id_] = parents[parents[id_]]
            id_ = parents[id_]
        return id_

    for id_, sample in sorted(test.items()):
        for dim in ("project", "algorithm", "lineage", "normalized_code_digest", "render_fingerprint"):
            first = shared.setdefault((dim, getattr(sample, dim)), id_)
            parents[root(id_)] = root(first)

    groups = defaultdict(list)
    for id_ in sorted(test):
        groups[root(id_)].append(id_)
    return list(groups.values())


def _paired(arms, groups, paired, study):
    interval_enabled = len(groups) >= study.min_groups
    random = Random(study.identity.seed)
    bootstrap = [
        random.choices(range(len(groups)), k=len(groups)) for _ in range(1000)
    ] if interval_enabled else []
    means = {
        arm: [
            fmean(paired[id_, arm].score if study.metric == "score"
                  else paired[id_, arm].accepted for id_ in group)
            for group in groups
        ]
        for arm in arms
    }
    def bounds(values):
        draws = sorted(fmean(values[i] for i in draw) for draw in bootstrap)
        return [draws[25], draws[974]] if draws else None

    comparisons = []
    for left, right in combinations(arms, 2):
        if left == study.candidate and right == study.incumbent:
            left, right = right, left
        gains = [b - a for a, b in zip(means[left], means[right], strict=True)]
        comparisons.append({
            "reference": left,
            "comparison": right,
            "mean_paired_gain": fmean(gains),
            "bootstrap_95": bounds(gains),
        })
    return comparisons, {
        arm: {"mean": fmean(values), "bootstrap_95": bounds(values)} for arm, values in means.items()
    }


def _observed_pins(study: Study) -> bool:
    identity = study.identity
    return (
        study.role in ROLES and study.target is not None
        and type(identity.peak_budget_bytes) is int and identity.peak_budget_bytes > 0
        and isinstance(identity.revision, str) and len(identity.revision) == 40
        and all(char in "0123456789abcdef" for char in identity.revision)
        and all(_digest(pin) for pin in (
            identity.partition_digest, identity.evaluator_digest, identity.runtime_digest,
            identity.tokenizer_digest, identity.arm_plan_digest, identity.rights_digest,
            identity.similarity_digest,
        ))
    )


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
        or type(study.min_gain) not in (int, float) or not 0 < study.min_gain <= 1
        or type(study.min_groups) is not int or study.min_groups < 2
        or study.metric not in ("score", "acceptance")
        or (study.role is not None and (study.role not in ROLES or any(
            sample.role != study.role for sample in samples
        )))
        or (study.target is not None and (
            type(study.target) not in (int, float) or not 0 < study.target <= 1
        ))
        or study.evidence_class not in ("synthetic", "observed")
        or not _digest(study.identity.base_digest)
        or type(identity.seed) is not int or not 0 <= identity.seed < 2**64
        or type(identity.context_limit) is not int or identity.context_limit <= 0
        or type(identity.latency_budget_ms) is not int or identity.latency_budget_ms <= 0
        or (identity.peak_budget_bytes is not None and (
            type(identity.peak_budget_bytes) is not int or identity.peak_budget_bytes <= 0
        ))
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
            or (row.accepted and (row.abstained or row.critical_failure))
        ):
            raise ValueError("invalid_outcome")
        paired[key] = row
    if len(paired) != len(test) * len(arms):
        raise ValueError("incomplete_pairs")

    groups = _groups(test)
    by_arm = {arm: [paired[id_, arm] for id_ in sorted(test)] for arm in arms}
    comparisons, grouped_scores = _paired(arms, groups, paired, study)
    primary = next(pair for pair in comparisons if pair["reference"] == study.incumbent
                   and pair["comparison"] == study.candidate)
    interval = primary["bootstrap_95"]

    def exceeds_budget(row):
        return (
            row.latency_ms > identity.latency_budget_ms
            or (identity.peak_budget_bytes is not None and row.peak_bytes is not None
                and row.peak_bytes > identity.peak_budget_bytes)
        )

    candidate_rows = by_arm[study.candidate]
    verified = (
        interval is not None and len(groups) >= MIN_OBSERVED_GROUPS
        and study.evidence_class == "observed" and _observed_pins(study)
        and all(row.peak_bytes is not None for row in rows)
        and independently_verified is not None
        and independently_verified(study, samples, rows) is True
    )
    if any(row.critical_failure or exceeds_budget(row) for row in candidate_rows):
        decision = "keep-baseline"
    elif not verified:
        decision = "insufficient-evidence"
    elif interval[0] < study.min_gain:
        decision = "keep-baseline"
    else:
        decision = "request-experiment"

    experiment_basis = "insufficient-evidence"
    if verified and not any(row.critical_failure for row in rows):
        eligible = [arm for arm in arms if arm != "approved_adapter" and all(
            not row.critical_failure and not exceeds_budget(row) for row in by_arm[arm]
        )]
        if eligible:
            intervals = [grouped_scores[arm]["bootstrap_95"] for arm in eligible]
            if any(bounds[0] >= study.target for bounds in intervals):
                experiment_basis = "keep-baseline"
            elif all(bounds[1] < study.target for bounds in intervals):
                experiment_basis = "residual-deficit"

    if decision == "request-experiment" and experiment_basis != "residual-deficit":
        decision = experiment_basis
    arm_failures = {}
    for arm, arm_rows in by_arm.items():
        failures = defaultdict(int)
        for row in arm_rows:
            if not row.accepted or exceeds_budget(row):
                failures[test[row.sample_id].algorithm] += 1
        arm_failures[arm] = dict(sorted(failures.items()))
    return {
        "evidence_class": study.evidence_class,
        "decision": decision,
        "role": study.role,
        "metric": study.metric,
        "independently_verified": bool(verified),
        "groups": len(groups),
        "mean_paired_gain": primary["mean_paired_gain"],
        "bootstrap_95": interval,
        "arms": {arm: _summary(arm_rows) for arm, arm_rows in by_arm.items()},
        "subgroup_failures": arm_failures[study.candidate],
        "subgroup_failures_by_arm": arm_failures,
        "paired_comparisons": comparisons,
        "grouped_scores": grouped_scores,
        "experiment_basis": experiment_basis,
    }


def assess_proposal(
    proposal: ExperimentProposal,
    study: Study,
    samples: tuple[Sample, ...],
    rows: tuple[Outcome, ...],
    independently_verified: Callable[[Study, tuple[Sample, ...], tuple[Outcome, ...]], bool] | None = None,
) -> dict:
    """Validate a dry configuration and determine whether independent review is justified."""
    validate_proposal(proposal, study, samples)
    if proposal.role not in ROLES or proposal.role != study.role:
        raise ValueError("unmatched_experiment_role")
    required = estimate_proposal_bytes(proposal)
    if required > proposal.peak_memory_estimate:
        raise ValueError("experiment_memory_underestimated")
    report = analyze(study, samples, rows, independently_verified)
    decision = "insufficient-evidence"
    if report["experiment_basis"] == "keep-baseline":
        decision = "keep-baseline"
    elif report["experiment_basis"] == "residual-deficit":
        decision = "request-experiment"
    return {
        "method": proposal.method,
        "role": proposal.role,
        "decision": decision,
        "estimated_floor_bytes": required,
        "training_authorized": False,
    }
