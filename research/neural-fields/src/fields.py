"""Original fixed-parameter field fixtures. No optimizer, trainer or artifact loader."""

from dataclasses import dataclass
import math
from typing import Callable


class FieldRefusal(ValueError):
    """Stable research contract failures."""


@dataclass(frozen=True)
class FieldSpec:
    spatial_dimensions: int
    time_conditioned: bool
    quantity: str
    domain: tuple[tuple[float, float], ...]
    limit: int
    memory_bytes: int


def inspect(spec: FieldSpec) -> None:
    if (type(spec.spatial_dimensions) is not int or not 1 <= spec.spatial_dimensions <= 4 or
        type(spec.time_conditioned) is not bool or not len(spec.domain) == spec.spatial_dimensions + int(spec.time_conditioned) or
        spec.quantity not in ("density", "colour", "state") or type(spec.limit) is not int or not 1 <= spec.limit <= 32768 or
        type(spec.memory_bytes) is not int or spec.limit * 96 > spec.memory_bytes or spec.memory_bytes > 16 * 1024**2):
        raise FieldRefusal("field_budget_or_axes")
    if any(len(interval) != 2 or not all(math.isfinite(x) for x in interval) or not -100 <= interval[0] < interval[1] <= 100
           for interval in spec.domain):
        raise FieldRefusal("field_domain")


def analytic(point: tuple[float, ...], time: float | None) -> float:
    shift = 0 if time is None else 0.35 * math.sin(math.tau * time)
    return math.exp(-3 * sum((x - (shift if i == 0 else 0))**2 for i, x in enumerate(point)))


def fourier(point: tuple[float, ...], time: float | None) -> float:
    shift = 0 if time is None else 0.35 * math.sin(math.tau * time)
    return max(0, math.prod(0.55 + 0.45 * math.cos(2.4 * (x - (shift if i == 0 else 0))) for i, x in enumerate(point)))


def periodic_fixture(point: tuple[float, ...], time: float | None) -> float:
    """Fixed periodic activations. Coefficients were written as fixture data."""
    inputs = point + (() if time is None else (time,))
    matrix = (
        (1.45, 0.72, -0.56, 1.21, 0.34), (-0.63, 1.4, 0.72, 0.85, 0.12),
        (0.25, 0.38, 1.6, -0.55, 1.19),
    )
    hidden = [math.sin(sum(w * x for w, x in zip(row, inputs))) for row in matrix]
    return (math.tanh(0.98 * hidden[0] - 0.32 * hidden[1] + 0.67 * hidden[2] + 0.18) + 1) / 2


def rgb_fixture(point: tuple[float, ...], time: float | None) -> tuple[float, float, float]:
    weight = analytic(point, time)
    return (0.15 + 0.45 * weight, 0.28 + 0.35 * weight, 0.24 + 0.15 * weight)


Port = Callable[[tuple[float, ...], float | None], float | tuple[float, float, float]]


def sample(spec: FieldSpec, clock_point: tuple[float, ...], engine: Port) -> tuple[float, ...]:
    inspect(spec)
    if len(clock_point) != len(spec.domain):
        raise FieldRefusal("coordinate_role_mismatch")
    if any(not math.isfinite(x) or not a <= x <= b for x, (a, b) in zip(clock_point, spec.domain, strict=True)):
        raise FieldRefusal("outside_field_domain")
    spatial = clock_point[:spec.spatial_dimensions]
    value = engine(spatial, clock_point[-1] if spec.time_conditioned else None)
    if type(value) not in (int, float, tuple):
        raise FieldRefusal("nonfinite_field_output")
    values = value if type(value) is tuple else (value,)
    if len(values) != (3 if spec.quantity == "colour" else 1) or any(type(x) not in (int, float) or not math.isfinite(x) or not 0 <= x <= 1 for x in values):
        raise FieldRefusal("nonfinite_field_output")
    return values


def diffuse(state: tuple[float, ...], width: int, height: int, steps: int, mask: tuple[bool, ...]) -> tuple[float, ...]:
    if any(type(n) is not int for n in (width, height, steps)) or not 2 <= width <= 64 or not 2 <= height <= 64 or not 0 <= steps <= 64 or width * height * steps > 65536:
        raise FieldRefusal("state_budget")
    if len(state) != width * height or len(mask) != len(state) or not all(type(v) is bool for v in mask) or any(not math.isfinite(x) or not 0 <= x <= 1 for x in state):
        raise FieldRefusal("disconnected_state_input")
    current = state
    for _ in range(steps):
        following = list(current)
        for i, value in enumerate(current):
            if not mask[i]:
                continue
            x, y = i % width, i // width
            nearby = [current[yy * width + xx] for xx, yy in ((x-1, y), (x+1, y), (x, y-1), (x, y+1))
                      if 0 <= xx < width and 0 <= yy < height and mask[yy * width + xx]]
            following[i] = (2 * value + sum(nearby)) / (2 + len(nearby))
        current = tuple(following)
    return current


def evaluate(spec: FieldSpec, engine: Port) -> dict:
    inspect(spec)
    if spec.quantity != "density" or not spec.time_conditioned or spec.spatial_dimensions != 3:
        raise FieldRefusal("matched_fixture_requires_dynamic_3d")
    times = {"interpolated": (0.125, 0.375), "unseen": (0.625, 0.9), "masked_patch": (0.25,)}
    offsets = (-0.7, -0.35, 0, 0.35, 0.7)
    if spec.limit < 600:
        raise FieldRefusal("field_evaluation_budget")
    baseline_errors: dict[str, float] = {}
    residuals: dict[str, float] = {}
    observed: set[float] = set()
    for part, phases in times.items():
        positions = [(x, y, z, t) for t in phases for x in offsets for y in offsets for z in (0, 0.3)
                     if part != "masked_patch" or (x >= 0.35 and y >= 0.35)]
        expected = [sample(spec, point, analytic)[0] for point in positions]
        measured = [sample(spec, point, engine)[0] for point in positions]
        observed.update(measured)
        residuals[part] = sum(abs(a-b) for a, b in zip(expected, measured, strict=True)) / len(expected)
        baseline_errors[part] = sum(abs(a-sample(spec, point, fourier)[0])
                                    for a, point in zip(expected, positions, strict=True)) / len(expected)
    p = (0.34, 0.27, 0.13, 0.45)
    center = sample(spec, p, engine)[0]
    forward = sample(spec, (p[0] + 0.001, *p[1:]), engine)[0]
    backward = sample(spec, (p[0] - 0.001, *p[1:]), engine)[0]
    return {"evidenceClass": "synthetic", "errors": residuals, "fourier_errors": baseline_errors,
            "constant_output": len(observed) == 1, "difference_of_local_slopes": abs(forward - 2*center + backward)/0.001,
            "replay": center == sample(spec, p, engine)[0], "measured_views": None, "artist_edit": None, "training": None}


CANDIDATES = ("periodic-network", "dynamic-field", "neural-cellular-automaton")


def decision(method: str, *, artifact_review: bool, hardware: bool, independent: bool, gain: float | None) -> str:
    if method not in CANDIDATES:
        raise FieldRefusal("unsupported_field_adapter")
    if not artifact_review or not hardware or not independent or gain is None or not math.isfinite(gain):
        return "insufficient-evidence"
    return "request-reviewed-experiment" if gain >= 0.15 else "keep-baseline"
