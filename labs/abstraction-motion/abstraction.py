"""Static optical structure and actual displacement on the same designed still life."""

import math
from form_grammar import Primitive, Refusal, bounded, svg

MODES = ("contour", "facets", "gesture", "optical", "kinetic", "score")
OBJECTS = (("vessel", 168, 126, 37), ("disc", 264, 106, 28), ("seed", 329, 169, 22))


def plan(mode, density=6, sample=0, *, reduced=True):
    if mode not in MODES or type(density) is not int or not 2 <= density <= 14:
        raise Refusal("abstraction_bounds")
    if type(sample) is not int or not 0 <= sample <= 3600 or type(reduced) is not bool:
        raise Refusal("motion_clock")
    tick = 0 if reduced else sample
    parts = [Primitive("ground", "line", (38, 230, 426, 230), 1, "ground", 1)]
    for i, (identity, x, y, r) in enumerate(OBJECTS):
        tint = (2, 3, 4)[i]
        if mode == "contour":
            polygon = (
                x - r,
                y + r,
                x - r * 0.8,
                y - r,
                x + r * 0.7,
                y - r,
                x + r,
                y + r,
            )
            parts.append(
                Primitive(identity, "line", polygon + polygon[:2], tint, identity, 3)
            )
        elif mode == "facets":
            parts.append(
                Primitive(
                    identity,
                    "polygon",
                    (
                        x - r,
                        y + r,
                        x - r * 0.7,
                        y - r,
                        x + r,
                        y - 0.4 * r,
                        x + r * 0.7,
                        y + r,
                    ),
                    tint,
                    identity,
                )
            )
            parts.append(
                Primitive(
                    identity + "-fold",
                    "polygon",
                    (x - r * 0.7, y - r, x, y + r, x + r, y - 0.4 * r),
                    5,
                    identity,
                )
            )
        elif mode == "gesture":
            coords = tuple(
                v
                for j in range(density + 1)
                for v in (x - r + 2 * r * j / density, y + math.sin(1.7 * j) * r * 0.8)
            )
            parts.append(Primitive(identity, "line", coords, tint, identity, 4))
        elif mode == "optical":
            for j in range(density):
                d = (j + 0.5) * 2 * r / density - r
                h = math.sqrt(max(0, r * r - d * d))
                parts.append(
                    Primitive(
                        f"{identity}-{j}",
                        "line",
                        (x + d, y - h, x + d + 3 * math.sin(j), y + h),
                        tint,
                        identity,
                        1.7,
                    )
                )
        elif mode == "kinetic":
            offset = 0 if reduced else 12 * math.sin(tick / 80 + i)
            parts.append(
                Primitive(identity, "circle", (x, y + offset, r * 0.83), tint, identity)
            )
        else:
            for j in range(density):
                angle = math.tau * j / density
                a, b = r * math.cos(angle), r * math.sin(angle)
                parts.append(
                    Primitive(
                        f"{identity}-{j}",
                        "line",
                        (x + 0.4 * a, y + 0.4 * b, x + a, y + b),
                        tint,
                        identity,
                        2,
                    )
                )
    return tuple(parts)


def replay(mode, tick_count, stride=24, reduced=True):
    if (
        type(tick_count) is not int
        or not 1 <= tick_count <= 720
        or type(stride) is not int
        or not 4 <= stride <= 120
    ):
        raise Refusal("motion_work_budget")
    return tuple(
        (tick, plan(mode, sample=tick, reduced=reduced))
        for tick in range(0, tick_count, stride)
    )


def assessment(mode, density):
    bounded(density, 2, 14, "motion_work_budget")
    return {
        "presentation": "optical-static"
        if mode == "optical"
        else "actual-motion"
        if mode == "kinetic"
        else "static",
        "accessibilityReview": "required"
        if mode in {"optical", "kinetic"}
        else "static-reference",
        "flashCertification": False,
    }


def artwork(mode, density=6):
    return svg(
        plan(mode, density), f"Contemporary still life — {mode}", width=460, height=270
    )
