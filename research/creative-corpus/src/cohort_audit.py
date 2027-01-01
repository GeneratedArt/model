"""Metadata-only split checks for independently attested local cohort manifests."""

from collections import Counter
from dataclasses import dataclass
from itertools import islice
import re

from corpus import Refusal, _captured_at

DIGEST = re.compile(r"sha256:[a-f0-9]{64}")
COHORTS = ("training", "validation", "private-evaluation")
FIELDS = ("artist", "project", "source_family", "algorithm_family", "seed_family",
          "structure", "decoded_render")


@dataclass(frozen=True)
class CohortStamp:
    cohort: str
    record: str
    artist: str
    project: str
    source_family: str
    algorithm_family: str
    seed_family: str
    structure: str
    decoded_render: str
    captured_at: str
    evidence_class: str
    comparison_basis: str


def audit_boundaries(stamps, current_epoch, verify_stamp):
    """Report aggregates only. The evaluator's authority attests each opaque metadata row."""
    stamps = tuple(islice(stamps, 10_001))
    if not 1 <= len(stamps) <= 10_000:
        raise Refusal("cohort_audit_bounds")
    epoch = current_epoch()
    if type(epoch) is not int or epoch < 0:
        raise Refusal("cohort_authority_unavailable")
    counts = Counter()
    groups = {}
    records = set()
    windows = {}
    collisions = set()
    bases = set()
    for stamp in stamps:
        if (
            not isinstance(stamp, CohortStamp) or stamp.cohort not in COHORTS
            or stamp.evidence_class not in ("observed", "synthetic")
            or any(not isinstance(value, str) or not DIGEST.fullmatch(value)
                   for value in (stamp.record, stamp.comparison_basis,
                                 *(getattr(stamp, name) for name in FIELDS)))
        ):
            raise Refusal("invalid_cohort_stamp")
        if current_epoch() != epoch or verify_stamp(stamp, epoch) is not True:
            raise Refusal("cohort_attestation_unavailable")
        captured = _captured_at(stamp.captured_at)
        if stamp.record in records:
            collisions.add("record")
        records.add(stamp.record)
        bases.add(stamp.comparison_basis)
        counts[stamp.cohort] += 1
        earlier, later = windows.get(stamp.cohort, (captured, captured))
        windows[stamp.cohort] = min(earlier, captured), max(later, captured)
        for field in FIELDS:
            key = field, getattr(stamp, field)
            if groups.setdefault(key, stamp.cohort) != stamp.cohort:
                collisions.add(field)
        if stamp.cohort == "private-evaluation" and stamp.evidence_class != "observed":
            collisions.add("synthetic_holdout")
    if len(bases) != 1:
        collisions.add("comparison_basis")
    if len(windows) != len(COHORTS):
        collisions.add("missing_cohort")
    ordered = [windows[cohort] for cohort in COHORTS if cohort in windows]
    if any(left[1] >= right[0] for left, right in zip(ordered, ordered[1:])):
        collisions.add("capture_time")
    if any(verify_stamp(stamp, epoch) is not True for stamp in stamps) or current_epoch() != epoch:
        raise Refusal("cohort_attestation_unavailable")
    return {
        "version": "cohort-boundary-audit/1",
        "status": "blocked" if collisions else "no_declared_overlap",
        "counts": dict(sorted(counts.items())),
        "reasons": sorted(collisions),
        "authorityEpoch": epoch,
        "trainingAuthorized": False,
        "qualificationAuthorized": False,
    }
