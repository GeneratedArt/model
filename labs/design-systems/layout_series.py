"""One reading contract and one time series across poster, repeat tile and mesh."""

from dataclasses import dataclass, replace
from math import hypot

from design_studies import (
    COPY,
    PROFILES,
    folded_object,
    poster,
    profile_metrics,
    repeat_tile,
)
from editable import grayscale_svg, relative_luminance
from form_grammar import DEFAULT_PALETTE, Refusal, bounded, svg

SERIES = (4, 6, 3, 7, 5, 8, 4, 6)
COMPARISONS = tuple(PROFILES) + ("diagonal-construction",)


@dataclass(frozen=True)
class LayoutControls:
    grid: tuple[int, int] | None = None
    margin: int | None = None
    title_scale: float = 36
    baseline_shift: float = 0
    thickness_mm: float = 2.4
    font: str = "system-sans"


def parse_layout(raw):
    if type(raw) is not dict or set(raw) != {
        "grid",
        "margin",
        "titleScale",
        "baselineShift",
        "thicknessMm",
        "font",
    }:
        raise Refusal("layout_fields")
    grid = raw["grid"]
    if grid is not None:
        if type(grid) is not list:
            raise Refusal("layout_grid")
        grid = tuple(grid)
    font = raw["font"]
    if font != "system-sans":
        raise Refusal("font_outlines_unapproved")
    title = bounded(raw["titleScale"], 26, 52, "layout_title")
    shift = bounded(raw["baselineShift"], -6, 6, "layout_baseline")
    thickness = bounded(raw["thicknessMm"], 0.75, 4.5, "object_thickness")
    profile_metrics("editorial-grid", grid, raw["margin"])
    return LayoutControls(grid, raw["margin"], title, shift, thickness, font)


def check_poster(parts, profile):
    """Conservative print-fixture checks. Rendered footprint and accessibility remain separate."""
    labels = [p for p in parts if p.shape == "label"]
    if tuple(p.id for p in labels) != ("caption", "title", "summary") or tuple(
        p.text for p in labels
    ) != (COPY[1], COPY[0], COPY[2]):
        raise Refusal("copy_or_reading_order")
    contrast_min = float("inf")
    baseline = 0
    for p in labels:
        if not p.text.isascii():
            raise Refusal("unsupported_script")
        x, y, size = p.coordinates
        # The editable sans text stays live. This is a conservative ASCII fixture envelope, not font measurement.
        limit = (
            x
            + sum(0.94 if c in "MW" else 0.44 if c in "ijl. " else 0.82 for c in p.text)
            * size
        )
        if limit > 582 or y + size * 0.28 > 420 or y - size <= baseline:
            raise Refusal("layout_overflow")
        ink = relative_luminance(DEFAULT_PALETTE[p.color])
        paper = relative_luminance(DEFAULT_PALETTE[0])
        math_contrast = (max(ink, paper) + 0.05) / (min(ink, paper) + 0.05)
        if size < 12 or math_contrast < 4.5:
            raise Refusal("readability_fixture")
        contrast_min = min(contrast_min, math_contrast)
        baseline = y
    for p in parts:
        if p.shape == "label":
            continue
        coords = p.coordinates
        if p.shape == "rect":
            x, y, w, h = coords
            coords = (x, y, x + w, y + h)
        if any(
            not (0 <= x <= 600 and 0 <= y <= 420)
            for x, y in zip(coords[::2], coords[1::2])
        ):
            raise Refusal("layout_overflow")
    return {
        "readingOrder": [p.id for p in labels],
        "minimumFixtureTypeSize": min(p.coordinates[2] for p in labels),
        "minimumContrast": round(contrast_min, 4),
        "moduleCount": sum(p.layer == "module" for p in parts),
        "profile": profile,
    }


def _diagonal(parts):
    result = []
    for p in parts:
        if p.layer in ("module", "motif") and p.shape == "rect":
            x, y, w, h = p.coordinates
            p = replace(
                p,
                shape="polygon",
                coordinates=(x, y + h * 0.65, x + w, y, x + w, y + h * 0.6, x, y + h),
            )
        result.append(p)
    return tuple(result)


def seam_signatures(tile, size=192):
    west, east, north, south = [], [], [], []
    for p in tile:
        if p.shape != "line":
            continue
        x, y, u, v = p.coordinates
        if x == 0:
            west.append((y, p.color, p.stroke))
        if u == size:
            east.append((v, p.color, p.stroke))
        if y == 0:
            north.append((x, p.color, p.stroke))
        if v == size:
            south.append((u, p.color, p.stroke))
    if (
        not west
        or not north
        or sorted(west) != sorted(east)
        or sorted(north) != sorted(south)
    ):
        raise Refusal("layout_tile_seam")
    return {"horizontalJoins": len(west), "verticalJoins": len(north)}


def studies(profile, sample, controls=LayoutControls()):
    if (
        profile not in COMPARISONS
        or type(sample) is not int
        or not 0 <= sample < len(SERIES)
    ):
        raise Refusal("layout_sample")
    base = profile if profile in PROFILES else "editorial-grid"
    density = SERIES[sample]
    fixed = poster(
        base,
        density,
        font=controls.font,
        grid=controls.grid,
        margin=controls.margin,
        title_scale=controls.title_scale,
        baseline_shift=controls.baseline_shift,
    )
    parts = _diagonal(fixed) if profile == "diagonal-construction" else fixed
    audit = check_poster(parts, profile)
    tile = repeat_tile(base, density, grid=controls.grid)
    diagonal = profile == "diagonal-construction"
    if diagonal:
        tile = _diagonal(tile)
    mesh = folded_object(
        base,
        density,
        grid=controls.grid,
        thickness_mm=controls.thickness_mm,
        material=True,
        diagonal=diagonal,
    )
    # Compare diagonal geometry against the same orthogonal grid; use a reference profile for other studies.
    if profile == "diagonal-construction":
        ablated = fixed
    else:
        ablated = poster(
            "editorial-grid" if base != "editorial-grid" else "repeat-construction",
            density,
            font=controls.font,
            grid=controls.grid,
            margin=controls.margin,
            title_scale=controls.title_scale,
            baseline_shift=controls.baseline_shift,
        )
    check_poster(ablated, profile)
    modules = [p for p in parts if p.layer == "module"]
    diagonals = sum(
        p.shape in ("polygon", "line")
        and hypot(
            p.coordinates[2] - p.coordinates[0], p.coordinates[3] - p.coordinates[1]
        )
        > 0
        for p in modules
    )
    poster_svg = svg(parts, COPY[0], width=600, height=420)
    return {
        "poster": poster_svg,
        "grayscale": grayscale_svg(poster_svg),
        "tile": svg(tile, "Original repeat", width=192, height=192),
        "object": mesh,
        "ablation": svg(ablated, COPY[0], width=600, height=420),
    }, {
        **audit,
        **seam_signatures(tile),
        "series": SERIES,
        "sample": sample,
        "density": density,
        "diagonalOrCurvedModules": diagonals,
        "comparisonKind": "shape-ablation" if diagonal else "reference-substitution",
        "copy": COPY,
        "palette": DEFAULT_PALETTE,
        "assetPermission": "none",
        "physicalUseApproval": False,
    }
