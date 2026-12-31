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


def weave(warp=8, weft=6, size=192, *, motif="neutral"):
    if motif != "neutral":
        raise Refusal("contextual_motif_not_authorized")
    if any(type(n) is not int or not 2 <= n <= 24 or n % 2 for n in (warp, weft)):
        raise Refusal("repeat_parity")
    bounded(size, 80, 512, "repeat_width")
    dx, dy = size / warp, size / weft
    horizontal = tuple(
        Primitive(
            f"weft-{r}", "line", (0, (r + 0.5) * dy, size, (r + 0.5) * dy), 3, "weft", 3
        )
        for r in range(weft)
    )
    vertical = tuple(
        Primitive(
            f"warp-{c}", "line", ((c + 0.5) * dx, 0, (c + 0.5) * dx, size), 2, "warp", 3
        )
        for c in range(warp)
    )
    crossings = tuple(
        (r, c, "warp" if (r + c) % 2 else "weft")
        for r in range(weft)
        for c in range(warp)
    )
    span = 0.22 * min(dx, dy)
    cuts = []
    for r, c, which in crossings:
        x, y = (c + 0.5) * dx, (r + 0.5) * dy
        segment = (
            (x, y - span, x, y + span)
            if which == "warp"
            else (x - span, y, x + span, y)
        )
        cuts.append(
            Primitive(
                f"over-{r}-{c}", "line", segment, 2 if which == "warp" else 3, "over", 3
            )
        )
    return Assembly((warp, weft), size, crossings, horizontal + vertical + tuple(cuts))


def verify(assembly):
    warp, weft = assembly.grid
    expected = {
        (r, c): "warp" if (r + c) % 2 else "weft"
        for r in range(weft)
        for c in range(warp)
    }
    if {(r, c): name for r, c, name in assembly.crossings} != expected or len(
        assembly.crossings
    ) != len(expected):
        raise Refusal("crossing_discontinuity")
    over = {p.id: p for p in assembly.lines if p.layer == "over"}
    if set(over) != {f"over-{r}-{c}" for r, c in expected}:
        raise Refusal("crossing_geometry")
    for (r, c), side in expected.items():
        x, y, u, v = over[f"over-{r}-{c}"].coordinates
        if (side == "warp" and (x != u or not y < v)) or (
            side == "weft" and (y != v or not x < u)
        ):
            raise Refusal("crossing_geometry")
    lines = {p.id: p for p in assembly.lines if p.layer in {"weft", "warp"}}
    if set(lines) != {f"warp-{c}" for c in range(warp)} | {
        f"weft-{r}" for r in range(weft)
    }:
        raise Refusal("strip_count")
    for p in lines.values():
        x, y, u, v = p.coordinates
        if p.layer == "weft" and not (x == 0 and u == assembly.size and y == v):
            raise Refusal("seam_discontinuity")
        if p.layer == "warp" and not (y == 0 and v == assembly.size and x == u):
            raise Refusal("seam_discontinuity")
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
