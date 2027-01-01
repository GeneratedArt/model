"""Editable mapping graph with explicit gaps, locks, delays and dependency spans."""

from __future__ import annotations

from dataclasses import dataclass, replace
from math import degrees, radians, sin, cos, atan2, hypot

from art_inputs import (
    MAX_ROWS,
    NUMERIC,
    STATES,
    InputError,
    bounded,
    choice,
    closed,
    integer,
    number,
    token,
    unique,
)

TARGETS = {
    "geometry",
    "colour",
    "composition",
    "motion",
    "density",
    "material",
    "texture",
    "dimension",
    "sound",
}
GAPS = {"mask", "silence", "static"}


@dataclass(frozen=True)
class Feature:
    index: int
    at_us: int
    status: str
    value: float | None
    uncertainty: float | None = None


@dataclass(frozen=True)
class Step:
    op: str
    settings: tuple


@dataclass(frozen=True)
class Control:
    key: str
    target: str
    unit: str
    rationale: str
    association: str
    steps: tuple[Step, ...]
    limit: tuple[float, float]
    gap: str
    seed: int
    locked: float | None


def parse_control(value) -> Control:
    c = closed(
        value, "id target unit rationale association steps limit gap seed locked"
    )
    limits = bounded(c["limit"], 2)
    if len(limits) != 2:
        raise InputError("mapping_arity")
    lo, hi = (number(v, 1e6) for v in limits)
    if lo >= hi:
        raise InputError("range_order")
    locked = c["locked"]
    if locked is not None and not lo <= number(locked, 1e6) <= hi:
        raise InputError("lock_range")
    steps = []
    for row in bounded(c["steps"], 8, empty=True):
        row = closed(row, "op settings")
        op = choice(
            row["op"],
            {
                "calibrate",
                "normalize",
                "mean",
                "threshold",
                "scale-time",
                "interpolate",
                "curve",
            },
            "mapping_operation",
        )
        args = bounded(row["settings"], 3)
        lengths = {
            "calibrate": 2,
            "normalize": 2,
            "mean": 1,
            "threshold": 3,
            "scale-time": 2,
            "interpolate": 1,
            "curve": 1,
        }
        if len(args) != lengths[op]:
            raise InputError("mapping_arity")
        vals = tuple(number(x, 1e6) for x in args)
        if op == "normalize" and vals[0] >= vals[1]:
            raise InputError("range_order")
        if op == "mean":
            vals = (integer(args[0], 1, 64),)
        elif op == "scale-time":
            vals = tuple(integer(x, 1, 1000) for x in args)
        elif op == "interpolate":
            vals = (integer(args[0], 1, 1_000_000),)
        elif op == "curve" and not 1 <= vals[0] <= 4:
            raise InputError("curve_range")
        steps.append(Step(op, vals))
    return Control(
        token(c["id"]),
        choice(c["target"], TARGETS, "mapping_target"),
        token(c["unit"]),
        token(c["rationale"]),
        choice(c["association"], {"literal", "expressive"}, "mapping_association"),
        tuple(steps),
        (lo, hi),
        choice(c["gap"], GAPS, "gap_policy"),
        integer(c["seed"], 0, 0xFFFFFFFF),
        locked,
    )


def parse_graph(value) -> tuple[Control, ...]:
    graph = closed(value, "version controls")
    integer(graph["version"], 1, 1)
    controls = tuple(parse_control(item) for item in bounded(graph["controls"], 16))
    unique([c.key for c in controls])
    return controls


@dataclass(frozen=True)
class Point:
    at_us: int
    value: float | None
    status: str
    influence: tuple[int, ...]
    uncertainty: float | None
    interpolant: float | None = None


def _scalar(point, step):
    if point.value is None:
        return point
    v, u = point.value, point.uncertainty
    match step.op:
        case "calibrate":
            scale, offset = step.settings
            v, u = v * scale + offset, None if u is None else abs(scale) * u
        case "normalize":
            lo, hi = step.settings
            v, u = (v - lo) / (hi - lo), None if u is None else u / (hi - lo)
        case "threshold":
            boundary, below, above = step.settings
            v, u = (below if v < boundary else above), None
        case "curve":
            power = step.settings[0]
            slope = power * abs(v) ** (power - 1)
            v, u = (
                (-1 if v < 0 else 1) * abs(v) ** power,
                None if u is None else slope * u,
            )
    return Point(
        point.at_us,
        number(v),
        point.status,
        point.influence,
        None if u is None else number(u),
        point.interpolant,
    )


def _mean(points, count):
    from collections import deque

    window = deque(maxlen=count)
    for point in points:
        if point.value is None:
            window.clear()
            yield point
        else:
            window.append(point)
            members = tuple(sorted({j for item in window for j in item.influence}))
            uncertainty = (
                None
                if any(x.uncertainty is None for x in window)
                else sum(x.uncertainty for x in window) / len(window)
            )
            yield Point(
                point.at_us,
                sum(x.value for x in window) / len(window),
                point.status if len(window) == 1 else "smoothed",
                members,
                uncertainty,
            )


def _interpolate(points, maximum):
    # Only holes explicitly marked estimated can acquire a value. A measured gap remains absent.
    for i, point in enumerate(points):
        if (
            point.status != "estimated"
            or point.value is not None
            or not 0 < i < len(points) - 1
        ):
            yield point
            continue
        a, b = points[i - 1], points[i + 1]
        span = b.at_us - a.at_us
        if a.value is None or b.value is None or not 0 < span <= maximum:
            yield point
            continue
        progress = (point.at_us - a.at_us) / span
        yield Point(
            point.at_us,
            a.value + (b.value - a.value) * progress,
            "estimated",
            tuple(sorted(set(a.influence + point.influence + b.influence))),
            None if a.uncertainty is None or b.uncertainty is None else (
                (1 - progress) * a.uncertainty + progress * b.uncertainty
            ),
            progress,
        )


def route(features: tuple[Feature, ...], control: Control) -> tuple[Point, ...]:
    if len(features) > MAX_ROWS or any(
        a.at_us > b.at_us for a, b in zip(features, features[1:])
    ):
        raise InputError("feature_order")
    unique([integer(f.index, 0, MAX_ROWS - 1) for f in features], "duplicate_feature_index")
    points = []
    for f in features:
        if f.status not in STATES:
            raise InputError("invalid_feature_state")
        if f.value is None and (f.uncertainty is not None or f.status in NUMERIC - {"estimated"}):
            raise InputError("invalid_feature_value")
        if f.value is not None and f.status not in NUMERIC:
            raise InputError("invalid_feature_value")
        u = None if f.uncertainty is None else number(f.uncertainty)
        if u is not None and u < 0:
            raise InputError("negative_uncertainty")
        v = None if f.value is None else number(f.value)
        points.append(Point(integer(f.at_us), v, f.status, (f.index,), u))
    if control.locked is not None:
        return tuple(Point(p.at_us, control.locked, "locked", (), None) for p in points)
    for step in control.steps:
        if step.op == "mean":
            points = tuple(_mean(points, step.settings[0]))
        elif step.op == "interpolate":
            points = tuple(_interpolate(points, step.settings[0]))
        elif step.op == "scale-time":
            a, b = step.settings
            points = tuple(
                replace(p, at_us=integer(p.at_us * a // b))
                for p in points
            )
        else:
            points = tuple(_scalar(p, step) for p in points)
    lo, hi = control.limit
    return tuple(
        Point(
            p.at_us,
            None if p.value is None else min(hi, max(lo, p.value)),
            p.status if p.value is None or lo <= p.value <= hi else "clipped",
            p.influence,
            p.uncertainty,
            p.interpolant,
        )
        for p in points
    )


def direction(a: float, b: float, progress: float) -> float | None:
    if not 0 <= number(progress) <= 1:
        raise InputError("direction_fraction")
    x = (1 - progress) * cos(radians(a)) + progress * cos(radians(b))
    y = (1 - progress) * sin(radians(a)) + progress * sin(radians(b))
    return None if hypot(x, y) < 1e-12 else degrees(atan2(y, x)) % 360


def present(graph, features, *, muted=False, static=False, solo=None, origins=None):
    if solo is not None and solo not in {control.key for control in graph}:
        raise InputError("unknown_solo")
    results = {}
    legend = []
    for control in graph:
        if solo is not None and control.key != solo:
            continue
        legend.append(
            {
                "control": control.key,
                "target": control.target,
                "unit": control.unit,
                "association": control.association,
                "range": control.limit,
                "gap": control.gap,
                "rationale": control.rationale,
                "steps": [x.op for x in control.steps],
                "locked": control.locked is not None,
            }
        )
        if origins is not None:
            legend[-1]["source"] = origins[control.key]
        if muted and control.target == "sound":
            continue
        points = route(features if origins is None else features[control.key], control)
        if static:
            points = points[:1]
        results[control.key] = points
    return legend, results


def change_spans(before, after):
    if set(before) != set(after):
        raise InputError("changed_control_set")
    changes = {}
    for key in before:
        if len(before[key]) != len(after[key]):
            raise InputError("changed_sampling_grid")
        changes[key] = tuple(
            (index, b.influence)
            for index, (a, b) in enumerate(zip(before[key], after[key]))
            if a != b
        )
    return changes
