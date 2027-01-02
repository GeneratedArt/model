"""Measure fixed synthetic fields and inspect separately verified inference receipts."""

import argparse
from dataclasses import dataclass
from hashlib import sha256
from itertools import product
import json
import math
from random import Random
import resource
from statistics import fmean
import sys
import time

from controls import fixed_growth as authored_growth
from fields import CANDIDATES, FieldRefusal, analytic, diffuse, fourier, periodic_fixture

SEED = 229
WORKLOAD = "field-growth-pairs/1"
SCENES = 12
MIN_GAIN = 0.15
MAX_VIEW_LEAK = 1e-6
MAX_EDIT_ERROR = 0.02
MAX_SLOPE_ERROR = 0.04
MAX_ALIAS_ERROR = 0.02
WIDTH, HEIGHT = 9, 7
MASK = tuple(i % WIDTH != WIDTH // 2 for i in range(WIDTH * HEIGHT))
VIEWS = ((0, 0, 1), (0, 1, 0), (1, 0, 0))
LOW, HIGH = (-0.55, -0.15, 0.2, 0.6), (-0.4, 0.12, 0.43)


def field_cases():
    """Freeze scene transforms and separate time from the three spatial coordinates."""
    random = Random(SEED)
    for _ in range(SCENES):
        yield random.uniform(-0.15, 0.15), random.uniform(-0.1, 0.1), random.uniform(0.13, 0.23)


def target(point, phase):
    x, y, z = point
    shift = 0.35 * math.sin(math.tau * phase)
    return math.exp(-3 * (x - shift) ** 2) * math.exp(-3 * y * y) * math.exp(-3 * z * z)


def shifted(method):
    def predict(point, phase, _view, scene_shift, edit):
        return method((point[0] - scene_shift - edit, point[1], point[2]), phase)
    return predict


def _unit(value):
    if type(value) not in (int, float) or not math.isfinite(value) or not 0 <= value <= 1:
        raise FieldRefusal("invalid_unit_prediction")
    return value


def field_errors(predict):
    scenes = []
    for scene_shift, time_shift, edit in field_cases():
        errors = {key: [] for key in ("interpolated", "unseen", "masked", "edit", "slope", "alias")}
        numbers = []
        view_leak = 0.0
        replay = True
        for split, phases, points in (
            ("interpolated", (0.16, 0.39), tuple(product(LOW, HIGH, (0.0, 0.31)))),
            ("unseen", (0.64, 0.87), tuple(product(LOW, HIGH, (0.13, 0.35)))),
            ("masked", (0.31, 0.76), tuple(product((0.23, 0.36), (0.22, 0.39), (0.11, 0.29)))),
        ):
            for phase, point in product(phases, points):
                phase += time_shift

                def get(spatial, offset=0, view=VIEWS[0]):
                    return _unit(predict(spatial, phase, view, scene_shift, offset))

                def oracle(spatial, offset=0):
                    x, y, z = spatial
                    return target((x - scene_shift - offset, y, z), phase)

                base = get(point)
                truth = oracle(point)
                numbers.append(base)
                errors[split].append(abs(base - truth))
                views = [base, *(get(point, view=view) for view in VIEWS[1:])]
                view_leak = max(view_leak, max(views) - min(views))
                errors["edit"].append(abs((get(point, edit) - base) - (oracle(point, edit) - truth)))
                x, y, z = point
                near_left, near_right = (x - 0.01, y, z), (x + 0.01, y, z)
                far_left, far_right = (x - 0.06, y, z), (x + 0.06, y, z)
                errors["slope"].append(abs(
                    (get(near_right) - get(near_left)) - (oracle(near_right) - oracle(near_left))
                ) / 0.02)
                errors["alias"].append(abs(
                    ((get(far_left) + get(far_right)) / 2 - base)
                    - ((oracle(far_left) + oracle(far_right)) / 2 - truth)
                ))
                replay = replay and get(point) == base
        means = {key: fmean(values) for key, values in errors.items()}
        scenes.append({
            **means,
            "loss": fmean(means[key] for key in ("interpolated", "unseen", "masked")),
            "viewLeak": view_leak,
            "constant": max(numbers) - min(numbers) < 1e-12,
            "replay": replay,
        })
    return scenes


def _neighbours(index):
    x, y = index % WIDTH, index // WIDTH
    return tuple(
        yy * WIDTH + xx for xx, yy in ((x - 1, y), (x + 1, y), (x, y - 1), (x, y + 1))
        if 0 <= xx < WIDTH and 0 <= yy < HEIGHT and MASK[yy * WIDTH + xx]
    )


NEIGHBOURS = tuple(_neighbours(index) for index in range(WIDTH * HEIGHT))


def growth_front(state, ticks):
    for _ in range(ticks):
        state = tuple(
            max(value, *(0.82 * state[j] for j in NEIGHBOURS[index])) if MASK[index] else value
            for index, value in enumerate(state)
        )
    return state


def diffusion(state, ticks):
    return diffuse(state, WIDTH, HEIGHT, ticks, MASK)


def fixed_growth(state, ticks):
    return authored_growth(state, WIDTH, HEIGHT, ticks, MASK)


def _front_oracle(anchors, ticks):
    def project(x, y):
        candidates = []
        for ax, ay, ink in anchors:
            distance = abs(ax - x) + abs(ay - y)
            if (ax < WIDTH // 2) == (x < WIDTH // 2) and distance <= ticks:
                candidates.append(ink * 0.82 ** distance)
        return max(candidates, default=0.0) if x != WIDTH // 2 else 0.29
    return tuple(project(i % WIDTH, i // WIDTH) for i in range(WIDTH * HEIGHT))


def growth_errors(predict):
    random = Random(SEED)
    scenes = []
    for _ in range(SCENES):
        left = (random.randrange(4), random.randrange(HEIGHT), random.uniform(0.55, 0.95))
        right = (random.randrange(5, WIDTH), random.randrange(HEIGHT), random.uniform(0.35, 0.8))

        def state(anchors):
            indexed = {x + y * WIDTH: value for x, y, value in anchors}
            return tuple(indexed.get(i, 0.0 if active else 0.29) for i, active in enumerate(MASK))

        def run(initial, ticks):
            result = predict(initial, ticks)
            if type(result) is not tuple or len(result) != len(MASK):
                raise FieldRefusal("invalid_state_prediction")
            return tuple(_unit(value) for value in result)

        errors = {}
        edited_errors = []
        locked_change = 0.0
        replay = True
        for key, ticks in (("short", 2), ("unseen", 6)):
            initial = state((left,))
            base = run(initial, ticks)
            edit = run(state((left, right)), ticks)
            before, after = _front_oracle((left,), ticks), _front_oracle((left, right), ticks)
            errors[key] = fmean(abs(a - b) for a, b in zip(base, before, strict=True))
            edited_errors.extend(
                abs((b - a) - (d - c)) for a, b, c, d in zip(base, edit, before, after, strict=True)
            )
            locked_change = max(locked_change, *(
                a for index, a in enumerate(base) if index % WIDTH > WIDTH // 2
            ), *(
                max(abs(a - b), abs(a - c)) for index, (a, b, c) in enumerate(
                    zip(base, edit, initial, strict=True)
                ) if not MASK[index]
            ), *(abs(a - b) for index, (a, b) in enumerate(zip(base, edit, strict=True))
                 if index % WIDTH < WIDTH // 2))
            replay = replay and run(initial, ticks) == base
        scenes.append({
            **errors, "loss": fmean(errors.values()), "edit": fmean(edited_errors),
            "lockedChange": locked_change, "replay": replay,
        })
    return scenes


def paired(reference, comparison):
    """Use one scene as the bootstrap unit. Individual pixels are correlated."""
    differences = [a["loss"] - b["loss"] for a, b in zip(reference, comparison, strict=True)]
    random = Random(SEED)
    draws = sorted(fmean(random.choices(differences, k=len(differences))) for _ in range(1000))
    return {"absoluteErrorReduction": fmean(differences), "bootstrap95": [draws[25], draws[974]]}


def summarize(rows):
    return {
        key: (all(row[key] for row in rows) if key == "replay" else
              any(row[key] for row in rows) if key == "constant" else
              max(row[key] for row in rows) if key in ("viewLeak", "lockedChange") else
              fmean(row[key] for row in rows))
        for key in rows[0]
    }


def _digest(value):
    return sha256(json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()).hexdigest()


@dataclass(frozen=True)
class InferenceReceipt:
    method: str
    artifact: str
    runtime: str
    workload: str
    revision: str
    evidence_digest: str
    elapsed_ms: int
    peak_bytes: int
    time_budget_ms: int
    reservation_bytes: int


def review_inference(receipt, candidate, independently_verified=None):
    """Score only a verified exact-run packet. Runtime, rights and evidence verification live outside this module."""
    method = receipt.method
    if method not in CANDIDATES:
        raise FieldRefusal("unsupported_field_adapter")
    growth = method == "neural-cellular-automaton"
    required = ({"loss", "short", "unseen", "edit", "lockedChange", "replay"} if growth else
                {"loss", "interpolated", "unseen", "masked", "edit", "alias", "slope",
                 "viewLeak", "constant", "replay"})
    if (
        len(candidate) != SCENES or any(set(row) != required for row in candidate)
        or any(type(row[key]) is not bool for row in candidate for key in required & {"constant", "replay"})
        or any(type(row[key]) not in (int, float) or not math.isfinite(row[key]) or row[key] < 0
               for row in candidate for key in required - {"constant", "replay"})
        or any(not math.isclose(row["loss"], fmean(row[key] for key in (
            ("short", "unseen") if growth else ("interpolated", "unseen", "masked")
        )), abs_tol=1e-12) or row["loss"] > 1 for row in candidate)
    ):
        raise FieldRefusal("unmatched_field_observations")
    for value, length in ((receipt.artifact, 64), (receipt.runtime, 64), (receipt.revision, 40)):
        if not isinstance(value, str) or len(value) != length or any(
            char not in "0123456789abcdef" for char in value
        ):
            raise FieldRefusal("unpinned_field_inference")
    if (
        receipt.workload != WORKLOAD or receipt.evidence_digest != _digest(candidate)
        or any(type(n) is not int or n <= 0 for n in (
            receipt.elapsed_ms, receipt.peak_bytes, receipt.time_budget_ms, receipt.reservation_bytes
        ))
    ):
        raise FieldRefusal("unmatched_field_inference")
    if independently_verified is None or independently_verified(receipt, candidate) is not True:
        return {"decision": "insufficient-evidence", "reason": "unverified-inference"}
    reference = growth_errors(growth_front) if growth else field_errors(shifted(analytic))
    comparison = paired(reference, candidate)
    summary = summarize(candidate)
    threshold = max(1e-12, MIN_GAIN * fmean(row["loss"] for row in reference))
    controls_failed = (
        not summary["replay"] or summary["edit"] > MAX_EDIT_ERROR
        or (growth and summary["lockedChange"] > 0)
        or (not growth and (summary["constant"] or summary["viewLeak"] > MAX_VIEW_LEAK
                           or summary["slope"] > MAX_SLOPE_ERROR or summary["alias"] > MAX_ALIAS_ERROR))
    )
    exceeded = receipt.elapsed_ms > receipt.time_budget_ms or receipt.peak_bytes > receipt.reservation_bytes
    passes = not controls_failed and not exceeded and comparison["bootstrap95"][0] >= threshold
    return {"decision": "request-reviewed-experiment" if passes else "keep-baseline",
            "comparison": comparison, "controlsFailed": controls_failed, "budgetExceeded": exceeded}


def benchmark():
    def measure(arms, evaluate):
        outcomes = {}
        for name, predict in arms:
            start = time.perf_counter_ns()
            values = evaluate(predict)
            outcomes[name] = values, time.perf_counter_ns() - start
        reference = outcomes["analytic"][0]
        return {
            name: {"metrics": summarize(rows), "paired": paired(reference, rows), "elapsedNs": elapsed}
            for name, (rows, elapsed) in outcomes.items()
        }

    fields = measure(
        (("analytic", shifted(analytic)), ("fourier", shifted(fourier)),
         ("fixedPeriodic", shifted(periodic_fixture))), field_errors
    )
    growth = measure(
        (("analytic", growth_front), ("diffusion", diffusion), ("fixedGrowth", fixed_growth)),
        growth_errors
    )
    return {
        "workload": WORKLOAD, "evidenceClass": "synthetic", "seed": SEED, "scenes": SCENES,
        "field": fields, "growth": growth,
        "peakProcessBytes": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        * (1 if sys.platform == "darwin" else 1024),
        "modelDecisions": {method: "insufficient-evidence" for method in CANDIDATES},
    }


if __name__ == "__main__":
    argparse.ArgumentParser(description=__doc__).parse_args()
    print(json.dumps(benchmark(), indent=2, allow_nan=False))
