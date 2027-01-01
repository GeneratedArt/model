"""Original editorial layouts and repeat cells using one copy deck and palette."""

from form_grammar import Primitive, Refusal, bounded, svg

COPY = ("A place to pause", "COURTYARD STUDIES", "A collection of forms and intervals.")
PROFILES = {
    "repeat-construction": (2, 2, False, 54),
    "curved-structure": (3, 1, True, 62),
    "geometric-facets": (4, 3, False, 47),
    "workshop-grid": (3, 2, False, 52),
    "spatial-division": (2, 3, False, 49),
    "editorial-grid": (5, 4, False, 40),
}


def profile_metrics(profile, grid=None, margin=None):
    if profile not in PROFILES:
        raise Refusal("design_profile")
    cols, rows, curve, inset = PROFILES[profile]
    if grid is not None:
        if (
            type(grid) is not tuple
            or len(grid) != 2
            or any(type(v) is not int or not 1 <= v <= 8 for v in grid)
        ):
            raise Refusal("layout_grid")
        cols, rows = grid
    if margin is not None:
        inset = bounded(margin, 36, 80, "layout_margin")
    return cols, rows, curve, inset


def poster(
    profile,
    density=5,
    *,
    font="system-sans",
    grid=None,
    margin=None,
    title_scale=40,
    baseline_shift=0,
):
    if profile not in PROFILES:
        raise Refusal("design_profile")
    if font != "system-sans":
        raise Refusal("font_outlines_unapproved")
    if type(density) is not int or not 2 <= density <= 10:
        raise Refusal("layout_density")
    cols, rows, curve, margin = profile_metrics(profile, grid, margin)
    title_scale = bounded(title_scale, 26, 52, "layout_title")
    baseline_shift = bounded(baseline_shift, -6, 6, "layout_baseline")
    width, height = 600, 420
    column = (width - 2 * margin) / cols
    cell = (height - 210) / rows
    parts = [
        Primitive(
            "caption",
            "label",
            (margin, 61 + baseline_shift, 14),
            2,
            "type",
            text=COPY[1],
        ),
        Primitive(
            "title",
            "label",
            (margin, 109 + baseline_shift, title_scale),
            1,
            "type",
            text=COPY[0],
        ),
        Primitive(
            "summary",
            "label",
            (margin, 392 + baseline_shift, 17),
            1,
            "type",
            text=COPY[2],
        ),
    ]
    for row in range(rows):
        for col in range(cols):
            x, y = margin + col * column, 145 + row * cell
            dim = (column * 0.8, cell * 0.84)
            name = f"module-{row}-{col}"
            color = 2 + (row + col) % 3
            if curve:
                parts.append(
                    Primitive(
                        name,
                        "line",
                        (
                            x,
                            y + dim[1],
                            x + dim[0] * 0.3,
                            y + 10,
                            x + dim[0] * 0.65,
                            y + dim[1] * 0.62,
                            x + dim[0],
                            y,
                        ),
                        color,
                        "module",
                        4 + col,
                    )
                )
            elif profile == "geometric-facets":
                a, b = dim
                parts.append(
                    Primitive(
                        name,
                        "polygon",
                        (
                            x + a * 0.5,
                            y,
                            x + a,
                            y + b * 0.6,
                            x + a * 0.65,
                            y + b,
                            x,
                            y + b * 0.55,
                        ),
                        color,
                        "module",
                    )
                )
            else:
                stretch = (
                    1
                    if profile != "spatial-division"
                    else (0.43 if (row + col) % 2 else 1)
                )
                parts.append(
                    Primitive(
                        name, "rect", (x, y, dim[0] * stretch, dim[1]), color, "module"
                    )
                )
    for i in range(density):
        x = margin + (width - 2 * margin) * (i + 0.5) / density
        parts.append(
            Primitive(f"cadence-{i}", "line", (x, 123, x, 132), 3, "cadence", 1)
        )
    return tuple(parts)


def repeat_tile(profile, density=5, *, grid=None):
    if profile not in PROFILES:
        raise Refusal("design_profile")
    bounded(density, 2, 10)
    if type(density) is not int:
        raise Refusal("layout_density")
    cols, rows, curve, _ = profile_metrics(profile, grid)
    w = 192
    result = []
    for j in range(rows):
        y = w * (j + 0.5) / rows
        result.append(Primitive(f"seam-h-{j}", "line", (0, y, w, y), 2, "join", 1))
    for k in range(cols):
        x = w * (k + 0.5) / cols
        result.append(Primitive(f"seam-v-{k}", "line", (x, 0, x, w), 3, "join", 1))
    for i in range(density):
        x = 12 + i * 168 / max(1, density - 1)
        if curve:
            result.append(
                Primitive(
                    f"core-{i}",
                    "circle",
                    (
                        x,
                        96,
                        5,
                    ),
                    4,
                    "motif",
                )
            )
        else:
            result.append(
                Primitive(
                    f"core-{i}", "rect", (x - 3, 88 - (i % 3) * 7, 6, 17), 4, "motif"
                )
            )
    return tuple(result)


def artwork(profile, density, format):
    if format == "poster":
        return svg(poster(profile, density), "A place to pause", width=600, height=420)
    if format == "tile":
        return svg(
            repeat_tile(profile, density), "Original repeat tile", width=192, height=192
        )
    raise Refusal("unsupported_medium")


def folded_object(
    profile, density=5, *, grid=None, thickness_mm=None, material=False, diagonal=False
):
    """Editable layered block mesh using the same profile grid and source-density input."""
    if profile not in PROFILES:
        raise Refusal("design_profile")
    if type(density) is not int or not 2 <= density <= 10:
        raise Refusal("layout_density")
    cols, rows, _, margin = profile_metrics(profile, grid)
    thickness = (
        (1.5 + density * 0.3)
        if thickness_mm is None
        else bounded(thickness_mm, 0.75, 4.5, "object_thickness")
    )
    segments = [("base", 0.0, 0.0, 0.0, 12.0, 8.0, thickness)]
    for j in range(rows):
        for i in range(cols):
            x = 0.8 + i * 10.4 / cols
            y = 0.8 + j * 6.4 / rows
            segments.append(
                (
                    f"fold-{j}-{i}",
                    x,
                    y,
                    thickness,
                    8.0 / cols,
                    4.7 / rows,
                    0.65 + margin / 120,
                )
            )
    output = [
        "# Contemporary layout exercise from original geometry.",
        "# Independent closed parts. Dimensions are illustrative.",
    ]
    if material:
        output.append("mtllib shared-palette.mtl")
    for index, (name, x, y, z, w, h, d) in enumerate(segments):
        output.append(f"o {name}")
        if material:
            output.append(f"usemtl slot-{0 if index == 0 else 2 + (index - 1) % 3}")
        for dx, dy, dz in (
            (0, 0, 0),
            (w, 0, 0),
            (w, h, 0),
            (0, h, 0),
            (0, 0, d),
            (w, 0, d),
            (w, h, d),
            (0, h, d),
        ):
            shear = (w * 0.18 * dy / h) if diagonal and index else 0
            output.append(f"v {x + dx + shear:.5f} {y + dy:.5f} {z + dz:.5f}")
        for face in (
            (1, 4, 3, 2),
            (5, 6, 7, 8),
            (1, 2, 6, 5),
            (2, 3, 7, 6),
            (3, 4, 8, 7),
            (4, 1, 5, 8),
        ):
            output.append("f " + " ".join(str(index * 8 + i) for i in face))
    return "\n".join(output) + "\n"
