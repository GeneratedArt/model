"""Finite cut-and-project, Penrose subdivision, and Poincaré-disk experiments."""

from collections import Counter, defaultdict, deque
from itertools import combinations, product
import math

from art_support import bounded, digest, integer

ROOT = math.sqrt(0.5)
PARALLEL = ((1, 0), (ROOT, ROOT), (0, 1), (-ROOT, ROOT))
INTERNAL = ((1, 0), (-ROOT, ROOT), (0, -1), (ROOT, ROOT))
PHI = (1 + math.sqrt(5)) / 2


def _project(point, axes):
    return sum(k * v[0] for k, v in zip(point, axes, strict=True)), sum(
        k * v[1] for k, v in zip(point, axes, strict=True)
    )


def _unit(point, axis):
    return tuple(value + (i == axis) for i, value in enumerate(point))


WINDOW_NORMALS = tuple((-b, a) for a, b in INTERNAL)
WINDOW_SUPPORTS = tuple(
    0.5 * sum(abs(a * x + b * y) for x, y in INTERNAL) for a, b in WINDOW_NORMALS
)


def _window_contains(point, offset):
    x, y = point
    u, v = offset
    # A tolerance band is owned by the low face and excluded by the high face.
    return all(
        -r - 1e-10 <= a * (x - u) + b * (y - v) < r - 1e-10
        for (a, b), r in zip(WINDOW_NORMALS, WINDOW_SUPPORTS, strict=True)
    )


def ammann_beenker(radius, crop, offset=(0.17, -0.23)):
    """Project Z⁴ faces with all vertices in the internal projected unit-cube window."""
    integer(radius, 2, 9, "cut_project_budget")
    bounded(crop, 0.5, 6, "cut_project_crop")
    u, v = (bounded(n, -0.75, 0.75, "window_offset") for n in offset)
    accepted = {
        p: _project(p, PARALLEL)
        for p in product(range(-radius, radius + 1), repeat=4)
        if _window_contains(_project(p, INTERNAL), (u, v))
    }
    cells = []
    pairs = tuple(combinations(range(4), 2))
    for p, (x, y) in accepted.items():
        if abs(x) > crop + 2 or abs(y) > crop + 2:
            continue
        for a, b in pairs:
            cycle = (p, _unit(p, a), _unit(_unit(p, a), b), _unit(p, b))
            if not all(vertex in accepted for vertex in cycle):
                continue
            polygon = tuple(accepted[vertex] for vertex in cycle)
            cx, cy = (sum(point[k] for point in polygon) / 4 for k in (0, 1))
            if abs(cx) <= crop and abs(cy) <= crop:
                cells.append(
                    {
                        "anchor": p,
                        "axes": (a, b),
                        "vertices": cycle,
                        "points": polygon,
                        "kind": "square" if b - a == 2 else "rhomb",
                        "geometry": digest(("ammann-beenker", p, a, b)),
                    }
                )
    return cells


def edge_counts(cells):
    counts = Counter()
    for cell in cells:
        vertices = cell["vertices"]
        for a, b in zip(vertices, vertices[1:] + vertices[:1], strict=True):
            counts[tuple(sorted((a, b)))] += 1
    return counts


def _coords(z):
    return z.real, z.imag


def penrose(level):
    """Robinson triangle substitution with rhombs assembled across their unique bases."""
    integer(level, 0, 7, "penrose_depth")
    triangles = []
    for i in range(10):
        b = complex(
            math.cos((2 * i - 1) * math.pi / 10), math.sin((2 * i - 1) * math.pi / 10)
        )
        c = complex(
            math.cos((2 * i + 1) * math.pi / 10), math.sin((2 * i + 1) * math.pi / 10)
        )
        if i % 2:
            b, c = c, b
        triangles.append((0, 0j, b, c))
    for _ in range(level):
        after = []
        for kind, a, b, c in triangles:
            if kind == 0:
                p = a + (b - a) / PHI
                after.extend(((0, c, p, b), (1, p, c, a)))
            else:
                q = b + (a - b) / PHI
                r = b + (c - b) / PHI
                after.extend(((1, r, c, a), (1, q, r, b), (0, r, q, a)))
        triangles = after

    def key(z):
        return round(z.real, 10), round(z.imag, 10)

    pending = defaultdict(list)
    for kind, a, b, c in triangles:
        pairs = ((a, b, c), (b, c, a), (a, c, b))
        # Base endpoints are the two equidistant from the third vertex.
        u, v, w = min(
            pairs, key=lambda tri: abs(abs(tri[0] - tri[2]) - abs(tri[1] - tri[2]))
        )
        pending[(kind, tuple(sorted((key(u), key(v)))))].append((u, v, w))
    rhombs, boundary = [], []
    for (kind, _), matches in pending.items():
        if len(matches) == 1:
            points = tuple(map(_coords, matches[0]))
            boundary.append(
                {
                    "kind": "thin" if kind == 0 else "thick",
                    "points": points,
                    "geometry": digest(("penrose-boundary", sorted(points))),
                }
            )
        elif len(matches) == 2:
            a, b, c = matches[0]
            d = matches[1][2]
            points = (a, b, c, d)
            center = sum(points) / 4
            cycle = sorted(
                points, key=lambda x: math.atan2((x - center).imag, (x - center).real)
            )
            points = tuple(map(_coords, cycle))
            rhombs.append(
                {
                    "kind": "thin" if kind == 0 else "thick",
                    "points": points,
                    "geometry": digest(("penrose-rhomb", sorted(points))),
                }
            )
        else:
            raise ValueError("penrose_duplicate_base")
    return {"rhombs": rhombs, "boundary": boundary, "triangles": len(triangles)}


def fundamental_triangle(p, q):
    """Angles π/2, π/p, π/q with the right angle at the origin."""
    integer(p, 3, 14, "hyperbolic_order")
    integer(q, 3, 14, "hyperbolic_order")
    b, c = math.pi / p, math.pi / q
    if 0.5 + 1 / p + 1 / q >= 1:
        raise ValueError("not_hyperbolic")
    x = math.tanh(math.acosh(math.cos(c) / math.sin(b)) / 2)
    y = math.tanh(math.acosh(math.cos(b) / math.sin(c)) / 2)
    return 0j, complex(x, 0), complex(0, y)


def geodesic(a, b):
    if abs(a) >= 1 or abs(b) >= 1 or abs(a - b) < 1e-12:
        raise ValueError("invalid_geodesic")
    det = a.real * b.imag - a.imag * b.real
    if abs(det) < 1e-12:
        return None
    h, k = (1 + abs(a) ** 2) / 2, (1 + abs(b) ** 2) / 2
    center = complex((h * b.imag - a.imag * k) / det, (a.real * k - h * b.real) / det)
    return center, math.sqrt(abs(center) ** 2 - 1)


def reflect(a, b, z):
    arc = geodesic(a, b)
    if arc is None:
        direction = (b - a) / abs(b - a)
        return direction * direction * z.conjugate()
    center, radius = arc
    return center + radius**2 / (z - center).conjugate()


def hyperbolic_disk(p=4, q=6, depth=7, pixels=400, minimum=1.5, cap=1600):
    root = fundamental_triangle(p, q)
    integer(depth, 0, 10, "disk_depth")
    integer(pixels, 32, 2048, "disk_pixels")
    integer(cap, 1, 4096, "disk_cell_budget")
    bounded(minimum, 0.25, 24, "disk_cutoff")
    queue = deque([(0, root)])
    seen = set()
    cells = []
    cutoff = 0
    while queue:
        level, triangle = queue.popleft()
        key = tuple(sorted((round(z.real, 9), round(z.imag, 9)) for z in triangle))
        if key in seen:
            continue
        seen.add(key)
        extent = max(abs(a - b) for a, b in combinations(triangle, 2)) * pixels / 2
        if extent < minimum or max(map(abs, triangle)) >= 1 - 1e-8:
            cutoff += 1
            continue
        if len(cells) >= cap:
            raise ValueError("disk_cell_budget")
        cells.append({"geometry": digest(key), "depth": level, "vertices": triangle})
        if level < depth:
            for a, b in zip(triangle, triangle[1:] + triangle[:1], strict=True):
                queue.append((level + 1, tuple(reflect(a, b, z) for z in triangle)))
    return {"cells": cells, "cutoff": cutoff}


def arc_path(points, scale, center):
    """Preserve circular geodesics as SVG arcs; coordinates use SVG's downward y axis."""

    def xy(z):
        return f"{z.real * scale + center:.5f} {z.imag * scale + center:.5f}"

    commands = [f"M {xy(points[0])}"]
    for a, b in zip(points, points[1:] + points[:1], strict=True):
        arc = geodesic(a, b)
        if arc is None:
            commands.append(f"L {xy(b)}")
        else:
            c, r = arc
            za, zb = a - c, b - c
            sweep = int((za.conjugate() * zb).imag > 0)
            commands.append(f"A {r * scale:.5f} {r * scale:.5f} 0 0 {sweep} {xy(b)}")
    return " ".join((*commands, "Z"))


def recursive_branches(depth, turn=0.46, shrink=0.68):
    """Grow a bounded binary ornament in normalized coordinates with stable branch paths."""
    integer(depth, 0, 10, "branch_depth")
    bounded(turn, 0.1, math.pi / 2, "branch_turn")
    bounded(shrink, 0.2, 0.85, "branch_shrink")
    pending = deque([("", (0.0, 0.0), -math.pi / 2, 1.0)])
    segments = []
    while pending:
        path, origin, heading, length = pending.popleft()
        tip = (
            origin[0] + length * math.cos(heading),
            origin[1] + length * math.sin(heading),
        )
        segments.append({"path": path, "begin": origin, "end": tip})
        if len(path) < depth:
            for index, direction in (("l", -1), ("r", 1)):
                pending.append(
                    (path + index, tip, heading + direction * turn, length * shrink)
                )
    return segments
