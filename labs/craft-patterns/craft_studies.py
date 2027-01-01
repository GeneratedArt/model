"""Neutral assembly diagrams. Contextual motif transfer requires separate authorization."""

import math
from dataclasses import dataclass
from form_grammar import Primitive, Refusal, bounded, svg


@dataclass(frozen=True)
class Assembly:
    grid: tuple[int, int]
    size: float
    crossings: tuple[tuple[int, int, str], ...]
    lines: tuple[Primitive, ...]
    spacing: float = 0
    clear_crossings: bool = False
    color_phase: int | None = None


def star(points=7):
    if type(points) is not int or not 3 <= points <= 12:
        raise Refusal("star_budget")
    ring = tuple(
        v
        for i in range(points * 2)
        for v in (
            96 + (78 if i % 2 == 0 else 41) * math.cos(math.pi * i / points),
            96 + (78 if i % 2 == 0 else 41) * math.sin(math.pi * i / points),
        )
    )
    return (
        Primitive("neutral-star", "polygon", ring, 2, "construction"),
        Primitive("construction-ring", "circle", (96, 96, 25), 4, "construction"),
    )


def _bands(warp, weft, size, spacing):
    if any(type(n) is not int or not 2 <= n <= 24 or n % 2 for n in (warp, weft)):
        raise Refusal("repeat_parity")
    bounded(size, 80, 512, "repeat_width")
    bounded(spacing, -0.22, 0.22, "repeat_spacing")
    dx, dy = size / warp, size / weft
    columns = tuple((c + 0.5 + spacing * (-1) ** c) * dx for c in range(warp))
    rows = tuple((r + 0.5 - spacing * (-1) ** r) * dy for r in range(weft))
    return columns, rows, min(dx, dy)


def _color(axis, index, phase):
    default = 2 if axis == "warp" else 3
    if phase is None:
        return default
    if type(phase) is not int or not 0 <= phase < 8:
        raise Refusal("color_phase")
    return 4 if (index + phase) % 2 == 0 else default


def _strip(axis, index, center, size, stroke, phase):
    if axis == "warp":
        return Primitive(
            f"warp-{index}",
            "line",
            (center, 0, center, size),
            _color(axis, index, phase),
            axis,
            stroke,
        )
    return Primitive(
        f"weft-{index}",
        "line",
        (0, center, size, center),
        _color(axis, index, phase),
        axis,
        stroke,
    )


def _crossing(row, column, x, y, side, span, stroke, clear, color):
    segment = (
        (x, y - span, x, y + span) if side == "warp" else (x - span, y, x + span, y)
    )
    top = Primitive(f"over-{row}-{column}", "line", segment, color, "over", stroke)
    if clear:
        return (
            Primitive(
                f"gap-{row}-{column}", "line", segment, 0, "underpass-mask", stroke * 2
            ),
            top,
        )
    return (top,)


def weave(
    warp=8,
    weft=6,
    size=192,
    *,
    motif="neutral",
    spacing=0,
    clear_crossings=False,
    color_phase=None,
):
    if motif != "neutral":
        raise Refusal("contextual_motif_not_authorized")
    if type(clear_crossings) is not bool:
        raise Refusal("crossing_geometry")
    columns, rows, pitch = _bands(warp, weft, size, spacing)
    stroke = min(3, pitch / 5) if clear_crossings else 3
    horizontal = tuple(
        _strip("weft", r, y, size, stroke, color_phase) for r, y in enumerate(rows)
    )
    vertical = tuple(
        _strip("warp", c, x, size, stroke, color_phase) for c, x in enumerate(columns)
    )
    crossings = tuple(
        (r, c, "warp" if (r + c) % 2 else "weft")
        for r in range(weft)
        for c in range(warp)
    )
    cuts = tuple(
        line
        for r, c, side in crossings
        for line in _crossing(
            r,
            c,
            columns[c],
            rows[r],
            side,
            0.22 * pitch,
            stroke,
            clear_crossings,
            _color(side, c if side == "warp" else r, color_phase),
        )
    )
    return Assembly(
        (warp, weft),
        size,
        crossings,
        horizontal + vertical + cuts,
        spacing,
        clear_crossings,
        color_phase,
    )


def verify(assembly):
    warp, weft = assembly.grid
    columns, rows, pitch = _bands(warp, weft, assembly.size, assembly.spacing)
    if type(assembly.clear_crossings) is not bool:
        raise Refusal("crossing_geometry")
    if len({line.id for line in assembly.lines}) != len(assembly.lines):
        raise Refusal("duplicate_line")
    expected = {
        (r, c): "warp" if (r + c) % 2 else "weft"
        for r in range(weft)
        for c in range(warp)
    }
    if {(r, c): name for r, c, name in assembly.crossings} != expected or len(
        assembly.crossings
    ) != len(expected):
        raise Refusal("crossing_discontinuity")

    stroke = min(3, pitch / 5) if assembly.clear_crossings else 3
    strips = tuple(line for line in assembly.lines if line.layer in {"weft", "warp"})
    if len(strips) != warp + weft:
        raise Refusal("strip_count")
    for line in strips:
        if line.shape != "line" or len(line.coordinates) != 4:
            raise Refusal("seam_discontinuity")
        x, y, u, v = line.coordinates
        axis = line.layer
        if axis == "weft" and not (x == 0 and u == assembly.size and y == v):
            raise Refusal("seam_discontinuity")
        if axis == "warp" and not (y == 0 and v == assembly.size and x == u):
            raise Refusal("seam_discontinuity")
    expected_strips = tuple(
        _strip(axis, i, center, assembly.size, stroke, assembly.color_phase)
        for axis, band in (("weft", rows), ("warp", columns))
        for i, center in enumerate(band)
    )
    if strips != expected_strips:
        raise Refusal("seam_discontinuity")
    # Inspect rendered coordinates against the intersection of the actual strips.
    for index, ((r, c), side) in enumerate(expected.items()):
        x = strips[weft + c].coordinates[0]
        y = strips[r].coordinates[1]
        span = 0.22 * pitch
        count = 2 if assembly.clear_crossings else 1
        start = len(strips) + index * count
        pair = assembly.lines[start : start + count]
        if len(pair) != count:
            raise Refusal("crossing_geometry")
        top = pair[-1]
        correct_segment = (
            (x, y - span, x, y + span) if side == "warp" else (x - span, y, x + span, y)
        )
        if (
            top.coordinates != correct_segment
            or top.id != f"over-{r}-{c}"
            or top.layer != "over"
            or top.color
            != (strips[weft + c].color if side == "warp" else strips[r].color)
            or top.shape != "line"
            or top.stroke != stroke
        ):
            raise Refusal("crossing_geometry")
        if assembly.clear_crossings:
            gap = pair[0]
            if (
                gap.id != f"gap-{r}-{c}"
                or gap.layer != "underpass-mask"
                or gap.color != 0
                or gap.shape != "line"
                or gap.stroke != stroke * 2
                or gap.coordinates != top.coordinates
            ):
                raise Refusal("crossing_geometry")
    if len(assembly.lines) != warp + weft + len(expected) * (
        2 if assembly.clear_crossings else 1
    ):
        raise Refusal("crossing_geometry")
    return {
        "stripCounts": assembly.grid,
        "seam": "matched",
        "crossings": len(expected),
        "manufacturingApproval": False,
    }


def artwork(assembly):
    verify(assembly)
    return svg(
        assembly.lines,
        "Neutral crossing assembly",
        width=assembly.size,
        height=assembly.size,
    )
