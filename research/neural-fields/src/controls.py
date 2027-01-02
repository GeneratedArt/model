"""Audit field controls on reviewed synthetic fixtures without loading models."""

from dataclasses import dataclass
import itertools
import math

from fields import (
    CANDIDATES,
    FieldRefusal,
    analytic,
    diffuse,
    fourier,
    periodic_fixture,
)


VIEWS = ((0, 0, 1), (0, 1, 0), (1, 0, 0))
TIMES = (0.125, 0.375, 0.625, 0.9)
EDIT = 0.19
SPOTS = tuple(
    itertools.product((-0.41, -0.13, 0.19, 0.47), (-0.31, 0.0, 0.36), (0.03, 0.42))
)


def spatial_edit(engine):
    """Apply a declared spatial translation at query time. View is a separate argument."""

    def sample(point, time, _view, offset):
        return engine((point[0] - offset, point[1], point[2]), time)

    return sample


def _reference(point, time, offset):
    """Independent separable expression for the matched analytic fixture."""
    x, y, z = point
    shift = 0.35 * math.sin(math.tau * time) + offset
    return math.exp(-3 * (x - shift) ** 2) * math.exp(-3 * y * y) * math.exp(-3 * z * z)


def audit(engine):
    """Quantify viewing leakage, edit fidelity and unresolved sampling on held-out points."""

    def get(point, time, view, offset):
        value = engine(point, time, view, offset)
        if (
            type(value) not in (int, float)
            or not math.isfinite(value)
            or not 0 <= value <= 1
        ):
            raise FieldRefusal("nonfinite_field_output")
        return value

    edited_errors = []
    baseline_errors = []
    leaks = []
    alias = []
    observations = []
    for point, time in itertools.product(SPOTS, TIMES):
        fixed = [get(point, time, view, 0) for view in VIEWS]
        leaks.append(max(fixed) - min(fixed))
        base = fixed[0]
        changed = get(point, time, VIEWS[0], EDIT)
        locked = _reference(point, time, 0)
        edited = _reference(point, time, EDIT)
        edited_errors.append(abs((changed - base) - (edited - locked)))
        baseline_errors.append(abs(base - locked))
        observations.append(base)
        x, y, z = point
        coarse = (
            get((x - 0.05, y, z), time, VIEWS[0], 0)
            + get((x + 0.05, y, z), time, VIEWS[0], 0)
        ) / 2
        alias.append(abs(coarse - base))
    count = len(observations)
    return {
        "evidenceClass": "synthetic",
        "positions": count,
        "heldOutViews": len(VIEWS),
        "viewLeakMax": max(leaks),
        "editDeltaMae": math.fsum(edited_errors) / count,
        "anchorMae": math.fsum(baseline_errors) / count,
        "aliasProbeMax": max(alias),
        "constantOutput": max(observations) - min(observations) < 1e-12,
        "replay": observations[0] == get(SPOTS[0], TIMES[0], VIEWS[0], 0),
    }


def fixed_growth(state, width, height, ticks, mask):
    for _ in range(ticks):
        neighborhood = diffuse(state, width, height, 1, mask)
        state = tuple(
            min(
                1.0,
                max(0.0, a + 0.16 * math.tanh(5 * (b - a)) + 0.05 * a * (1 - a)),
            )
            if keep
            else a
            for a, b, keep in zip(state, neighborhood, mask, strict=True)
        )
    return state



def state_comparison():
    """Compare local analytic diffusion to an authored two-activation growth fixture."""
    width, height, ticks = 11, 9, 8
    mask = tuple(i % width != 5 for i in range(width * height))
    left = tuple(0.7 if i == 46 else 0.0 for i in range(width * height))
    right = tuple(0.7 if i == 51 else 0.0 for i in range(width * height))

    pure = diffuse(left, width, height, ticks, mask)
    fixed = fixed_growth(left, width, height, ticks, mask)
    changed = fixed_growth(tuple(max(a, b) for a, b in zip(left, right, strict=True)), width, height, ticks, mask)
    return {
        "width": width,
        "height": height,
        "ticks": ticks,
        "analyticMass": math.fsum(pure),
        "fixedGrowthMass": math.fsum(fixed),
        "maskUnchanged": all(
            a == b for a, b, keep in zip(fixed, changed, mask, strict=True) if not keep
        ),
        "unrelatedComponentUnchanged": all(
            a == b
            for i, (a, b) in enumerate(zip(fixed, changed, strict=True))
            if i % width < 5
        ),
        "editObserved": changed != fixed,
        "provenance": "authored-parameters",
    }


@dataclass(frozen=True)
class Review:
    method: str
    artifact: str | None = None
    local_runtime: str | None = None
    inference_rights: bool = False
    reservation_bytes: int = 0
    independent: bool = False


def assess_inference(review):
    """Describe what is missing. This boundary acquires and executes no artifacts."""
    if review.method not in CANDIDATES:
        raise FieldRefusal("unsupported_field_adapter")
    if (
        type(review.reservation_bytes) is not int
        or not 0 <= review.reservation_bytes <= 2**40
    ):
        raise FieldRefusal("invalid_inference_reservation")
    artifact = review.artifact or ""
    missing = []
    if not (
        artifact.startswith("sha256:")
        and len(artifact) == 71
        and all(c in "0123456789abcdef" for c in artifact[7:])
    ):
        missing.append("reviewed-artifact-identity")
    if review.inference_rights is not True:
        missing.append("inference-rights")
    if not review.local_runtime:
        missing.append("qualified-local-runtime")
    if review.reservation_bytes == 0:
        missing.append("device-reservation")
    if review.independent is not True:
        missing.append("independent-review")
    return {
        "method": review.method,
        "validation": "blocked" if missing else "ready-for-separate-review",
        "missing": missing,
        "adapterExecution": "unmeasured",
        "decision": "insufficient-evidence",
    }


def evaluate_controls():
    return {
        "analytic": audit(spatial_edit(analytic)),
        "fourier": audit(spatial_edit(fourier)),
        "fixedPeriodic": audit(spatial_edit(periodic_fixture)),
        "state": state_comparison(),
        "optionalInference": [
            assess_inference(Review(method)) for method in CANDIDATES
        ],
    }
