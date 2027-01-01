"""One stable object inventory, three views and a synchronized plan-space diagram."""

from dataclasses import dataclass, replace
from itertools import combinations
from math import cos, sin

from editable import grayscale_svg
from form_grammar import Primitive, Refusal, bounded, svg
from viewpoints import (
    CAMERA_ANGLES,
    COURTYARD,
    HELD_OUT,
    _flatten,
    _validate,
    _vertices,
    composite,
    perspective,
    project,
    reveal,
)

TRACE = (0, 95, 235, 400, 610, 765, 895, 1000)


@dataclass(frozen=True)
class ViewControls:
    horizon: int = 152
    aperture: int = 226
    pace: int = 100
    reverse: bool = False
    views: int = 3
    plane: str = "front"
    depth_order: str = "far-first"


def parse_view(raw):
    keys = {"horizon", "aperture", "pace", "reverse", "views", "plane", "depthOrder"}
    if type(raw) is not dict or set(raw) != keys:
        raise Refusal("view_fields")
    for field, a, b in (
        ("horizon", 80, 240),
        ("aperture", 100, 380),
        ("pace", 25, 200),
        ("views", 2, 3),
    ):
        if type(raw[field]) is not int:
            raise Refusal("view_bounds")
        bounded(raw[field], a, b, "view_bounds")
    if (
        type(raw["reverse"]) is not bool
        or raw["plane"] not in ("front", "roof")
        or raw["depthOrder"] not in ("far-first", "near-first-study")
    ):
        raise Refusal("view_mode")
    return ViewControls(
        raw["horizon"],
        raw["aperture"],
        raw["pace"],
        raw["reverse"],
        raw["views"],
        raw["plane"],
        raw["depthOrder"],
    )


def visible_perspective(boxes, horizon):
    """Reuse the pinned pinhole projection and cull back-facing box planes."""
    _validate(boxes)
    for a, b in combinations(boxes, 2):
        if max(a.x, b.x) < min(a.x + a.width, b.x + b.width) and max(a.z, b.z) < min(
            a.z + a.depth, b.z + b.depth
        ):
            raise Refusal("occlusion_conflict")
    guide = perspective(boxes, horizon)[:4]
    marks = list(guide)
    for b in sorted(boxes, key=lambda box: (-box.z, box.id)):
        coords = [project(*point, horizon=horizon) for point in _vertices(b)]
        planes = [("face", (0, 1, 2, 3), 2)]
        if b.height < 1.9:
            planes.append(("cap", (3, 2, 6, 7), 4))
        if b.x > 0:
            planes.append(("side-left", (0, 4, 7, 3), 3))
        elif b.x + b.width < 0:
            planes.append(("side-right", (1, 5, 6, 2), 3))
        for name, indices, color in planes:
            marks.append(
                Primitive(
                    f"{b.id}-{name}",
                    "polygon",
                    _flatten(coords[i] for i in indices),
                    color,
                    b.id,
                )
            )
    return tuple(marks)


def _translation(part, prefix, offset):
    values = part.coordinates
    if part.shape in ("rect", "circle", "label"):
        coords = (values[0] + offset, *values[1:])
    else:
        coords = tuple(v + offset if i % 2 == 0 else v for i, v in enumerate(values))
    return replace(part, id=f"{prefix}-{part.id}", coordinates=coords)


def plan_view(boxes, config, start, stop):
    """Use the viewing-window depth axis so each visible band has a matching plan footprint."""
    marks = [
        Primitive("travel-axis", "line", (38, 319, 432, 319), 1, "guide", 1),
        Primitive(
            "window-in-plan",
            "rect",
            (38 + start * 0.72, 81, (stop - start) * 0.72, 219),
            5,
            "guide",
        ),
    ]
    for b in boxes:
        x = 38 + (35 + 54 * b.z) * 0.72
        y = 172 + 29 * b.x
        w = b.depth * 35 * 0.72
        marks.append(
            Primitive(f"plan-{b.id}", "rect", (x, y, w, 10 + b.width * 15), 2, b.id)
        )
    for i, angle in enumerate(CAMERA_ANGLES[: config.views]):
        # A schematic direction indicator for the corresponding orthographic plane.
        x, y = 90 + 104 * i, 332
        marks.append(
            Primitive(
                f"source-camera-{i}",
                "line",
                (x, y, x + 36 * sin(angle), y - 32 * cos(angle)),
                3,
                "camera",
                2,
            )
        )
    return tuple(marks)


def comparison(*, scene="courtyard", tick=3, config=ViewControls(), monochrome=False):
    if (
        scene not in ("courtyard", "held-out")
        or type(tick) is not int
        or not 0 <= tick < len(TRACE)
    ):
        raise Refusal("view_clock")
    if type(monochrome) is not bool:
        raise Refusal("view_presentation")
    # Verify direct API configurations too, including booleans disguised as numbers.
    config = parse_view(
        {
            "horizon": config.horizon,
            "aperture": config.aperture,
            "pace": config.pace,
            "reverse": config.reverse,
            "views": config.views,
            "plane": config.plane,
            "depthOrder": config.depth_order,
        }
    )
    boxes = COURTYARD if scene == "courtyard" else HELD_OUT
    progress = TRACE[tick] / 1000
    t = min(1.0, progress * config.pace / 100)
    start = (1 - t if config.reverse else t) * (540 - config.aperture)
    stop = start + config.aperture
    projection = visible_perspective(boxes, config.horizon)
    window = reveal(
        boxes,
        progress=progress,
        reverse=config.reverse,
        width=config.aperture,
        pace=config.pace / 100,
    )
    planes = composite(
        boxes, cameras=config.views, plane=config.plane, depth_order=config.depth_order
    )
    figures = (plan_view(boxes, config, start, stop), projection, window, planes)
    titles = (
        "Source plan",
        "One-point projection",
        "Progressive window",
        "Selected planes",
    )
    parts = []
    for i, (title, items) in enumerate(zip(titles, figures, strict=True)):
        offset = 460 * i
        parts.append(
            Primitive(
                f"heading-{i}",
                "label",
                (27 + offset, 48, 23),
                1,
                "annotation",
                text=title,
            )
        )
        parts.extend(_translation(p, i, offset) for p in items)
    art = svg(
        tuple(parts),
        "Study of a courtyard from different viewing positions",
        width=1840,
        height=390,
    )
    return grayscale_svg(art) if monochrome else art, {
        "scene": scene,
        "subjectIds": [b.id for b in boxes],
        "sample": tick,
        "fixedTrace": TRACE,
        "viewWindow": [start, stop],
        "revealedIds": [p.layer for p in window if p.layer != "view-window"],
        "convergence": [230, config.horizon],
        "depthOrder": config.depth_order,
        "plane": config.plane,
        "views": [
            {
                "view": i,
                "azimuthRadians": a,
                "subjectIds": [p.layer for p in planes if p.id.endswith(f"-view-{i}")],
            }
            for i, a in enumerate(CAMERA_ANGLES[: config.views])
        ],
        "monochrome": monochrome,
        "historicalLineage": "comparison only",
    }
