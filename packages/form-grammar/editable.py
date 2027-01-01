"""Geometry-level measurements and replay for the existing original form operators."""

from dataclasses import asdict
from hashlib import sha256
import json
import math
import re

from form_grammar import (
    DEFAULT_PALETTE,
    OPERATORS,
    PROFILES,
    Plan,
    Refusal,
    diagram,
    original,
    plan,
)


# A control may move supporting geometry. This contract makes that influence explicit.
LAYERS = {
    "proportion": ("object", "lighting", "texture", "gesture"),
    "axis": ("object", "lighting", "texture", "gesture"),
    "grid": ("grid",),
    "viewpoint": ("object",),
    "mass": ("object", "lighting"),
    "repetition": ("rhythm",),
    "line-weight": ("perspective", "gesture"),
    "material": ("rhythm",),
    "light": ("lighting",),
    "negative-space": (
        "type",
        "field",
        "perspective",
        "gesture",
        "grid",
        "rhythm",
        "ornament",
    ),
    "texture": ("texture",),
    "ornament": ("ornament",),
    "gesture": ("gesture",),
    "hierarchy": ("type",),
    "rhythm": ("rhythm",),
}
DEPENDENCIES = {
    "grid": ("negative-space", "line-weight"),
    "light": ("proportion", "axis", "mass"),
    "texture": ("proportion", "axis"),
    "rhythm": ("repetition",),
    "material": ("repetition",),
}


def operator_contract():
    return {
        name: {
            "type": "integer",
            "bounds": [operator.minimum, operator.maximum],
            "default": operator.default,
            "metric": operator.metric,
            "affectedLayers": LAYERS[name],
            "dependsOn": DEPENDENCIES.get(name, ()),
            "invariants": ["same subject", "same palette", "same copy"],
        }
        for name, operator in OPERATORS.items()
    }


def relative_luminance(color):
    channels = [int(color[i : i + 2], 16) / 255 for i in (1, 3, 5)]
    linear = [
        v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4 for v in channels
    ]
    return sum(a * b for a, b in zip(linear, (0.2126, 0.7152, 0.0722)))


def grayscale_svg(markup):
    palette = {}
    for color in DEFAULT_PALETTE:
        y = relative_luminance(color)
        channel = 12.92 * y if y <= 0.0031308 else 1.055 * y ** (1 / 2.4) - 0.055
        palette[color] = "#" + f"{round(channel * 255):02x}" * 3

    return re.sub(
        r'(fill|stroke)="(#[0-9a-f]{6})"',
        lambda m: f'{m[1]}="{palette.get(m[2], m[2])}"',
        markup,
    )


def observed(primitives):
    """Measure the emitted marks, rather than echoing incoming control values."""
    by_id = {p.id: p for p in primitives}
    if len(by_id) != len(primitives):
        raise Refusal("duplicate_primitive")
    marker = by_id["marker"].coordinates
    min_x, max_x = min(marker[::2]), max(marker[::2])
    min_y, max_y = min(marker[1::2]), max(marker[1::2])
    corners = tuple(zip(marker[::2], marker[1::2]))
    area = (
        abs(
            sum(
                a[0] * b[1] - b[0] * a[1]
                for a, b in zip(corners, corners[1:] + corners[:1])
            )
        )
        / 2
    )
    repeats = [p for p in primitives if p.layer == "rhythm"]
    original_stroke = by_id["gesture"].coordinates
    return {
        "width-to-height": round((max_x - min_x) / (max_y - min_y), 8),
        "principal-axis-offset": (min_x + max_x) / 2 - 360,
        "bay-count": sum(p.layer == "grid" for p in primitives) - 1,
        "horizontal-plane-offset": marker[3] - marker[1],
        "filled-share": round(area / (720 * 460), 8),
        "repeat-count": len(repeats),
        "stroke-width": by_id["horizon"].stroke,
        "material-cue-index": repeats[0].coordinates[2],
        "light-band-count": sum(p.layer == "lighting" for p in primitives),
        "outer-inset": by_id["court"].coordinates[0],
        "grain-count": sum(p.layer == "texture" for p in primitives),
        "margin-motif-count": sum(p.layer == "ornament" for p in primitives),
        "bend-amount": max(original_stroke[1::2]) - min(original_stroke[1::2]),
        "title-scale": by_id["title"].coordinates[2],
        "repeat-step-variation": round(
            max(p.coordinates[1] for p in repeats)
            - min(p.coordinates[1] for p in repeats),
            8,
        ),
    }


def geometry_digest(primitives):
    rows = [asdict(p) for p in primitives]
    return sha256(
        json.dumps(
            rows, sort_keys=True, separators=(",", ":"), allow_nan=False
        ).encode()
    ).hexdigest()


def edit(recipe: Plan, changes, graph=None):
    if type(changes) is not dict:
        raise Refusal("recipe_fields")
    values = dict(recipe.controls)
    return plan(
        {
            "version": recipe.version,
            "profile": recipe.profile,
            "context": recipe.context,
            "requested": values | changes,
            "required": {},
            "locks": {name: values[name] for name in recipe.locked},
            "bindings": dict(recipe.observations),
            "subject": "courtyard-marker",
        },
        graph,
    )


def compare_edit(recipe: Plan, operator, value, graph=None):
    if operator not in OPERATORS:
        raise Refusal("unknown_operator")
    current = diagram(recipe)
    revised = edit(recipe, {operator: value}, graph)
    after = diagram(revised)
    a, b = {p.id: p for p in current}, {p.id: p for p in after}
    ids = sorted(key for key in a.keys() | b.keys() if a.get(key) != b.get(key))
    affected = sorted({((b.get(key) or a[key]).layer) for key in ids})
    if not set(affected) <= set(LAYERS[operator]):
        raise Refusal("unexpected_edit_influence")
    metric = OPERATORS[operator].metric
    previous, changed = observed(current)[metric], observed(after)[metric]
    return revised, {
        "operator": operator,
        "metric": metric,
        "before": previous,
        "after": changed,
        "measurableEffect": not math.isclose(previous, changed, abs_tol=1e-10),
        "changedIds": ids,
        "changedLayers": affected,
        "locked": list(recipe.locked),
        "beforeDigest": geometry_digest(current),
        "afterDigest": geometry_digest(after),
    }


def ablations(profile, graph=None):
    """Counterfactual alternatives for all 15 operators on the same initial recipe."""
    if profile not in PROFILES:
        raise Refusal("unknown_profile")
    baseline = original(profile)
    outputs = {}
    for key, operator in OPERATORS.items():
        current = dict(baseline.controls)[key]
        # Compare against a nearby valid value. Spatial bounds are still checked by the planner.
        other = current + 1 if current < operator.maximum else current - 1
        outputs[key] = compare_edit(baseline, key, other, graph)[1]
    return outputs
