"""One original courtyard through three contemporary viewpoints."""

from dataclasses import dataclass
import math
from form_grammar import Primitive, Refusal, bounded, svg


@dataclass(frozen=True)
class Box:
    id: str
    x: float
    z: float
    width: float
    depth: float
    height: float


COURTYARD = (
    Box("near-left", -1.65, 2.4, 0.58, 0.48, 1.35),
    Box("near-right", 1.25, 2.7, 0.56, 0.42, 0.95),
    Box("middle-left", -1.9, 4.6, 0.69, 0.58, 1.92),
    Box("middle-right", 1.52, 4.4, 0.45, 0.54, 1.26),
    Box("gate", -0.46, 7.3, 0.92, 0.4, 2.1),
)
HELD_OUT = COURTYARD + (Box("far-post", 2.17, 7.7, 0.47, 0.53, 1.55),)
CAMERA_ANGLES = (-0.42, 0.19, 0.61)


def project(x, y, z, *, horizon=160, center=230):
    bounded(z, 0.25, 40, "behind_camera")
    bounded(horizon, 80, 240, "horizon_bounds")
    return center + 186 * x / z, horizon + 186 * (1.9 - y) / z


def _flatten(points):
    return tuple(value for pair in points for value in pair)


def _vertices(b):
    h = b.height
    return (
        (b.x, 0, b.z),
        (b.x + b.width, 0, b.z),
        (b.x + b.width, h, b.z),
        (b.x, h, b.z),
        (b.x, 0, b.z + b.depth),
        (b.x + b.width, 0, b.z + b.depth),
        (b.x + b.width, h, b.z + b.depth),
        (b.x, h, b.z + b.depth),
    )


def _validate(boxes):
    if not 1 <= len(boxes) <= 16 or len({b.id for b in boxes}) != len(boxes):
        raise Refusal("scene_identity")
    for b in boxes:
        bounded(b.x, -3, 3)
        bounded(b.z, 0.25, 32, "behind_camera")
        for value in (b.width, b.depth, b.height):
            bounded(value, 0.05, 4)


def perspective(boxes=COURTYARD, horizon=160):
    _validate(boxes)
    scene = [
        Primitive("horizon", "line", (23, horizon, 437, horizon), 2, "guide", 1),
        Primitive(
            "orthogonal-l",
            "line",
            _flatten([project(-2.2, 0, z, horizon=horizon) for z in (2, 18)]),
            2,
            "guide",
            1,
        ),
        Primitive(
            "orthogonal-r",
            "line",
            _flatten([project(2.2, 0, z, horizon=horizon) for z in (2, 18)]),
            2,
            "guide",
            1,
        ),
        Primitive("vanish", "circle", (230, horizon, 3), 3, "guide"),
    ]
    for b in sorted(boxes, key=lambda box: (-box.z, box.id)):
        coords = [project(*point, horizon=horizon) for point in _vertices(b)]
        for label, idx, color in (
            ("cap", (3, 2, 6, 7), 4),
            ("side", (1, 5, 6, 2), 3),
            ("face", (0, 1, 2, 3), 2),
        ):
            scene.append(
                Primitive(
                    f"{b.id}-{label}",
                    "polygon",
                    _flatten([coords[i] for i in idx]),
                    color,
                    b.id,
                )
            )
    return tuple(scene)


def reveal(boxes=COURTYARD, *, progress=0.3, reverse=False, width=260, pace=1.0):
    """Fixed plan coordinates behind a modern bounded viewing aperture."""
    _validate(boxes)
    t = min(
        1.0,
        bounded(progress, 0, 1, "reveal_progress")
        * bounded(pace, 0.25, 4, "reveal_pace"),
    )
    span = bounded(width, 100, 380, "view_width")
    if type(reverse) is not bool:
        raise Refusal("reveal_direction")
    if reverse:
        t = 1 - t
    start = t * (540 - span)
    stop = start + span
    scene = [
        Primitive("aperture", "rect", (32, 100, span, 201), 5, "view-window"),
        Primitive("plan-path", "line", (32, 220, 32 + span, 220), 2, "view-window", 2),
    ]
    for b in boxes:
        left = 35 + 54 * b.z
        right = left + 35 * b.depth
        lo, hi = max(start, left), min(stop, right)
        if hi > lo:
            scene.append(
                Primitive(
                    b.id,
                    "rect",
                    (32 + lo - start, 166 + 27 * b.x, hi - lo, 20 + 15 * b.width),
                    2,
                    b.id,
                )
            )
    return tuple(scene)


def composite(boxes=COURTYARD, *, cameras=3, plane="front", depth_order="far-first"):
    _validate(boxes)
    if (
        type(cameras) is not int
        or not 2 <= cameras <= 3
        or plane not in {"front", "roof"}
        or depth_order not in {"far-first", "near-first-study"}
    ):
        raise Refusal("view_count_or_plane")
    scene = []
    for i in range(cameras):
        phi = CAMERA_ANGLES[i]
        foot = 35 + i * (391 / cameras)
        scene.append(
            Primitive(
                f"camera-{i}", "line", (foot, 315, foot + 115, 315), 2, "guide", 2
            )
        )
        direction = -1 if depth_order == "far-first" else 1
        for b in sorted(boxes, key=lambda box: (direction * box.z, box.id)):
            multiplier = 16 + 9 * i
            local_points = []
            vertices = _vertices(b)
            for x, y, z in [
                vertices[j]
                for j in ((0, 1, 2, 3) if plane == "front" else (3, 2, 6, 7))
            ]:
                dx = math.cos(phi) * x + math.sin(phi) * (z - 4)
                dy = math.sin(phi) * x - math.cos(phi) * (z - 4)
                local_points.append(
                    (foot + 55 + multiplier * dx, 265 - 41 * y + 20 * dy)
                )
            scene.append(
                Primitive(
                    f"{b.id}-view-{i}",
                    "polygon",
                    _flatten(local_points),
                    (2, 3, 4)[i],
                    b.id,
                )
            )
    return tuple(scene)


def plate():
    variants = (
        ("ONE-POINT STUDY", perspective()),
        ("PROGRESSIVE WINDOW", reveal(width=310)),
        ("SELECTED CAMERA PLANES", composite()),
    )
    scene = []
    for i, (tag, group) in enumerate(variants):
        offset = 460 * i
        scene.append(
            Primitive(
                f"heading-{i}", "label", (23 + offset, 56, 22), 1, "heading", text=tag
            )
        )
        for p in group:
            data = tuple(
                v + offset if j % 2 == 0 else v for j, v in enumerate(p.coordinates)
            )
            if p.shape in {"rect", "circle"}:
                data = (p.coordinates[0] + offset, *p.coordinates[1:])
            scene.append(
                Primitive(
                    f"{i}-{p.id}", p.shape, data, p.color, p.layer, p.stroke, p.text
                )
            )
    return svg(
        tuple(scene), "A courtyard and three viewing systems", width=1380, height=370
    )


def source_plan(boxes=COURTYARD):
    """Plan-view footprints and selected viewing origins for the same stable scene."""
    _validate(boxes)
    scene = [
        Primitive("edge", "rect", (32, 32, 396, 270), 5, "field"),
        Primitive("spine", "line", (230, 277, 230, 54), 1, "guide", 2),
        Primitive(
            "camera-narrow",
            "line",
            (230, 300, 210, 239, 250, 239, 230, 300),
            3,
            "camera",
            2,
        ),
        Primitive("camera-left", "line", (68, 276, 150, 191), 2, "camera", 2),
        Primitive("camera-right", "line", (390, 276, 304, 193), 4, "camera", 2),
    ]
    for b in boxes:
        scene.append(
            Primitive(
                b.id,
                "rect",
                (230 + b.x * 64, 280 - b.z * 26, b.width * 64, b.depth * 26),
                2,
                b.id,
            )
        )
    return svg(
        tuple(scene), "Source courtyard with camera marks", width=460, height=335
    )
