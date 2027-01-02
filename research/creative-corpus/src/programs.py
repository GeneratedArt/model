"""Original bounded vector studies and independent CPU pixel renderer."""

import json
import math
import random
from decimal import Decimal, ROUND_HALF_UP

SIZE = 48
METHODS = (
    "branching",
    "field-flow",
    "packing",
    "checker",
    "harmonics",
    "sites",
    "radial",
    "distance",
    "shader-tiles",
)
BRIEFS = {
    "branching": "Grow a symmetric branching structure while keeping its base fixed.",
    "field-flow": "Let ribbons turn through a slow field around a fixed central axis.",
    "packing": "Arrange separated discs inside a square, with open margins.",
    "checker": "Offset alternating modules and preserve the outer border.",
    "harmonics": "Draw a repeating harmonic loop with an unbroken outline.",
    "sites": "Mark corresponding sites and connect nearby pairs.",
    "radial": "Repeat rays around a locked centre at evenly spaced angles.",
    "distance": "Trace nested distance bands without changing the square bounds.",
    "shader-tiles": "Place interior tessellated blocks on the fixed 48-pixel sampling grid.",
}


DESCRIPTIONS = {
    "branching": "Grow each segment into two rotated and shortened children on a fixed depth.",
    "field-flow": "Displace each row by a seeded sinusoid and join adjacent samples.",
    "packing": "Jitter circular centres and vary radii inside a regular grid.",
    "checker": "Offset alternating rows of rectangles and vary the height with the seed.",
    "harmonics": "Connect samples of two periodic functions to form a closed contour.",
    "sites": "Join seeded points when their Euclidean distance is below ten units.",
    "radial": "Connect inner and outer samples along evenly spaced polar directions.",
    "distance": "Trace nested axis-aligned contours at seed-dependent spacings.",
    "shader-tiles": "Compare fragment position against half-open rectangle bounds to select one of two grays.",
}


def shapes(method, seed):
    rng = random.Random(seed)
    match method:
        case "branching":
            output = []

            def branch(x, y, angle, length, depth):
                end = x + math.cos(angle) * length, y + math.sin(angle) * length
                output.append(("line", x, y, *end))
                if depth:
                    for side in (-1, 1):
                        branch(
                            *end,
                            angle + side * (0.32 + seed % 4 * 0.06),
                            length * 0.64,
                            depth - 1,
                        )

            branch(24, 42, -math.pi / 2, 14, 3)
            return tuple(output)
        case "field-flow":
            output = []
            for row in range(4, 41, 5):
                for x in range(5, 40, 4):
                    trace = lambda t: row + 3 * math.sin(t / 7 + row / 4 + seed / 7)
                    output.append(("line", x, trace(x), x + 4, trace(x + 4)))
            return tuple(output)
        case "packing":
            return tuple(
                (
                    "circle",
                    x + 0.5 * rng.random(),
                    y + 0.5 * rng.random(),
                    1 + rng.random() * 2,
                    0,
                )
                for x in range(8, 41, 8)
                for y in range(8, 41, 8)
            )
        case "checker":
            return tuple(
                ("rect", x, y, 5, 3 + seed % 3)
                for row, y in enumerate(range(8, 40, 6))
                for x in range(7 + row % 2 * 4, 40, 8)
            )
        case "harmonics":

            def point(step):
                angle = step * math.tau / 64
                return 24 + 15 * math.sin(angle * 2), 24 + 14 * math.sin(
                    angle * 3 + seed * 0.21
                )

            return tuple(("line", *point(i), *point(i + 1)) for i in range(64))
        case "sites":
            points = tuple((rng.randint(6, 42), rng.randint(6, 42)) for _ in range(15))
            return tuple(
                ("line", *a, *b)
                for i, a in enumerate(points)
                for b in points[i + 1 :]
                if math.dist(a, b) < 10
            ) + tuple(("circle", x, y, 1.4, 0) for x, y in points)
        case "radial":
            a = tuple(math.tau * i / (9 + seed % 5) for i in range(9 + seed % 5))
            return tuple(
                (
                    "line",
                    24 + 4 * math.cos(angle),
                    24 + 4 * math.sin(angle),
                    24 + 17 * math.cos(angle),
                    24 + 17 * math.sin(angle),
                )
                for angle in a
            )
        case "distance":
            return tuple(
                ("line", *a, *b)
                for inset in range(5, 21, 4 + seed % 2)
                for a, b in zip(
                    (
                        (inset, inset),
                        (48 - inset, inset),
                        (48 - inset, 48 - inset),
                        (inset, 48 - inset),
                    ),
                    (
                        (48 - inset, inset),
                        (48 - inset, 48 - inset),
                        (inset, 48 - inset),
                        (inset, inset),
                    ),
                )
            )
        case "shader-tiles":
            return tuple(
                ("rect", x + (rng.randrange(3) if row % 2 else 0), y, 4, 5)
                for row, y in enumerate((7, 17, 27, 37))
                for x in (4, 13, 22, 31)
            )
        case _:
            raise ValueError("unapproved_method")


def geometry(method, seed, broken=False):
    base = tuple(
        (kind, *(round(c, 4) for c in coords)) for kind, *coords in shapes(method, seed)
    )
    if not broken:
        return base
    kind, x, y, a, b = base[0]
    offset = ("line", x + 5, y, a + 5, b) if kind == "line" else (kind, x + 5, y, a, b)
    return (offset, *base[1:])


def replay(shapes, scale, frames):
    """Parameter convention shared across generated language targets."""
    unit = Decimal("0.0001")
    multiplier = Decimal(str(scale)).quantize(unit, rounding=ROUND_HALF_UP)
    return {
        "frames": frames,
        "hz": 24,
        "geometry": [
            [
                kind,
                *[
                    float(
                        (Decimal(str(value)) * multiplier).quantize(
                            unit, rounding=ROUND_HALF_UP
                        )
                    )
                    for value in coords
                ],
            ]
            for kind, *coords in shapes
        ],
    }


def program(shapes, language, scale=1, frames=48):
    literal = json.dumps(shapes, separators=(",", ":"))
    if language == "python3":
        return f"""import json
import math

geometry = {literal}
scale = {scale}
frame_count = {frames}
scale_units = math.floor(scale * 10000 + 0.5)
scene = [[kind, *[(math.floor(value * 10000 + 0.5) * scale_units + 5000) // 10000 / 10000
                   for value in coords]] for kind, *coords in geometry]
print(json.dumps({{"frames": frame_count, "hz": 24, "geometry": scene}}))
"""
    if language == "javascript":
        return f"""const geometry = {literal};
const scale = {scale};
const frameCount = {frames};
const scaleUnits = Math.floor(scale * 10000 + 0.5);
const scene = geometry.map(([kind, ...coords]) =>
  [kind, ...coords.map((value) => Math.floor((Math.floor(value * 10000 + 0.5) * scaleUnits + 5000) / 10000) / 10000)]);
process.stdout.write(JSON.stringify({{ frames: frameCount, hz: 24, geometry: scene }}));
"""
    if language == "wgsl":
        terms = [
            f"(pixel.x >= {x:.1f}f && pixel.x < {x + w:.1f}f && "
            f"pixel.y >= {y:.1f}f && pixel.y < {y + h:.1f}f)"
            for kind, x, y, w, h in shapes
            if kind == "rect"
        ]
        if len(terms) != len(shapes) or scale != 1 or frames != 48:
            raise ValueError("unsupported_shader_recipe")
        mask = "\n    || ".join(terms)
        return (
            "@fragment fn tiles(@builtin(position) pixel: vec4f) -> @location(0) vec4f {\n"
            f"  let ink = {mask};\n"
            "  let gray = select(244.0f / 255.0f, 24.0f / 255.0f, ink);\n"
            "  return vec4f(gray, gray, gray, 1.0f);\n"
            "}\n"
        )
    raise ValueError("unsupported_renderer_target")


def raster(geometry):
    """A plain pixel-centre oracle. No generated program is executed to draw pixels."""
    pixels = [[244] * SIZE for _ in range(SIZE)]
    for kind, x, y, a, b in geometry:
        for j in range(SIZE):
            py = j + 0.5
            for i in range(SIZE):
                px = i + 0.5
                if kind == "line":
                    dx, dy = a - x, b - y
                    square = dx * dx + dy * dy
                    t = (
                        0
                        if square == 0
                        else min(1, max(0, ((px - x) * dx + (py - y) * dy) / square))
                    )
                    ink = (px - x - t * dx) ** 2 + (py - y - t * dy) ** 2 < 0.48
                elif kind == "circle":
                    ink = (px - x) ** 2 + (py - y) ** 2 < a * a
                else:
                    ink = x <= px < x + a and y <= py < y + b
                if ink:
                    pixels[j][i] = 24
    return tuple(tuple(row) for row in pixels)


def svg(geometry):
    body = []
    for kind, x, y, a, b in geometry:
        if kind == "line":
            body.append(
                f'<line x1="{x}" y1="{y}" x2="{a}" y2="{b}" stroke-width="1.4"/>'
            )
        elif kind == "circle":
            body.append(f'<circle cx="{x}" cy="{y}" r="{a}"/>')
        else:
            body.append(f'<rect x="{x}" y="{y}" width="{a}" height="{b}"/>')
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" fill="#f4f4f4"/><g fill="#181818" stroke="#181818">'
        + "".join(body)
        + "</g></svg>\n"
    )
