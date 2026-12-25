#!/usr/bin/env python3
"""Independent reference values for bench/algorithms.

Written from the published definitions in docs/, in different arithmetic from the
TypeScript library: big integers, exact rationals, 256-bit fixed point and 50-digit
decimals. Standard library only.

usage: make_vectors.py            write ../fixtures/vectors.json
       make_vectors.py --check    fail if the committed file differs
"""
import json
import math
import pathlib
import sys
from decimal import Decimal, getcontext
from fractions import Fraction
from itertools import combinations

M32 = 0xFFFFFFFF
getcontext().prec = 50


def imul(a, b):
    return (a * b) & M32


def mulberry(seed, count):
    """32-bit outputs as integers. Divide by 2**32 for the uniform value."""
    out = []
    for k in range(1, count + 1):
        z = (seed + k * 0x6D2B79F5) & M32  # closed form of the counter
        z = imul(z ^ (z >> 15), z | 1)
        z ^= (z + imul(z ^ (z >> 7), z | 61)) & M32
        out.append(z ^ (z >> 14))
    return out


GRADIENTS = [(1, 0), (-1, 0), (0, 1), (0, -1), (1, 1), (-1, 1), (1, -1), (-1, -1)]


def noise(seed, x, y):
    """Exact rational evaluation of the interpolation polynomial."""
    ix, iy = math.floor(x), math.floor(y)
    fx, fy = x - ix, y - iy
    total = Fraction(0)
    for cx in (0, 1):
        for cy in (0, 1):
            h = (imul((ix + cx) & M32, 374761393) + imul((iy + cy) & M32, 668265263) + seed) & M32
            h = imul(h ^ (h >> 13), 1274126177)
            gx, gy = GRADIENTS[(h ^ (h >> 16)) & 7]
            wx, wy = (6 * t**5 - 15 * t**4 + 10 * t**3 for t in (fx, fy))
            weight = (wx if cx else 1 - wx) * (wy if cy else 1 - wy)
            total += weight * (gx * (fx - cx) + gy * (fy - cy))
    return float(total)


def escape(cx, cy, limit, bits=256):
    """Fixed-point iteration with 256 fractional bits."""
    one = 1 << bits
    ax, ay = (int(Fraction(c) * one) for c in (cx, cy))
    x = y = 0
    for n in range(1, limit + 1):
        x, y = ((x * x - y * y) >> bits) + ax, ((2 * x * y) >> bits) + ay
        if x * x + y * y > 4 * one * one:
            return n
    return limit


def life_populations(cells, size, generations):
    """Set of live cells and neighbour tallies, on a torus."""
    live, out = set(cells), [len(cells)]
    for _ in range(generations):
        tally = {}
        for x, y in live:
            for dx, dy in ((-1, -1), (0, -1), (1, -1), (-1, 0), (1, 0), (-1, 1), (0, 1), (1, 1)):
                key = ((x + dx) % size, (y + dy) % size)
                tally[key] = tally.get(key, 0) + 1
        live = {c for c, n in tally.items() if n == 3 or (n == 2 and c in live)}
        out.append(len(live))
    return out


def automaton(rule, width, steps):
    """Whole rows as integers, one output bit per neighbourhood mask."""
    full = (1 << width) - 1
    row, rows = 1 << (width // 2), []
    for _ in range(steps + 1):
        rows.append(format(row, f"0{width}b"))
        left, mid, right, new = row >> 1, row, (row << 1) & full, 0
        for pattern in range(8):
            if rule >> pattern & 1:
                a = left if pattern & 4 else ~left
                b = mid if pattern & 2 else ~mid
                c = right if pattern & 1 else ~right
                new |= a & b & c & full
        row = new
    return rows


def lorenz(t_end, order=30, steps=200):
    """Taylor series of the Lorenz system (10, 28, 8/3) from (1, 1, 1), 50 digits."""
    s, r, b = Decimal(10), Decimal(28), Decimal(8) / 3
    h = Decimal(t_end) / steps
    state = [Decimal(1)] * 3
    for _ in range(steps):
        x, y, z = [state[0]], [state[1]], [state[2]]
        for k in range(order):
            xz = sum(x[i] * z[k - i] for i in range(k + 1))
            xy = sum(x[i] * y[k - i] for i in range(k + 1))
            x.append(s * (y[k] - x[k]) / (k + 1))
            y.append((r * x[k] - y[k] - xz) / (k + 1))
            z.append((xy - b * z[k]) / (k + 1))
        state = [sum(c[k] * h**k for k in range(order + 1)) for c in (x, y, z)]
    return [float(v) for v in state]


def forest_weight(n, edges):
    """Smallest maximal forest by exhaustive search."""
    def components(chosen):
        groups = [{v} for v in range(n)]
        for i in chosen:
            a, b, _ = edges[i]
            ga, gb = (next(g for g in groups if v in g) for v in (a, b))
            if ga is not gb:
                ga |= gb
                groups.remove(gb)
        return len(groups)
    size = n - components(range(len(edges)))
    return min((sum(edges[i][2] for i in c) for c in combinations(range(len(edges)), size)
                if components(c) == n - size), default=0)


SEEDS = [0, 1, 0xDEADBEEF, 0x7FFFFFFF, 0x80000000, 0xFFFFFFFF]
POINTS = [(0.5, 0.5), (0.25, 0.75), (3.125, -2.375), (-0.5, -0.5), (-7.0625, 11.9375), (1000.3, -999.7), (0.0, 0.0), (5.0, -3.0), (2.0, 0.5),
          (4100.5, 0.25), (0.75, -4099.5), (70000.25, 131073.5), (-1000000.75, 16777217.5), (1073741827.25, -1073741830.5)]
CS = [(0.0, 0.0), (-2.0, 0.0), (2.0, 0.0), (0.25, 0.0), (0.26, 0.0), (0.3, 0.5), (-0.75, 0.1), (-0.75, 0.01), (0.5, 0.5), (1.0, 1.0),
      (-1.0, 0.0), (0.0, 1.0), (-1.7548776662466927, 0.0), (-0.7436438870371587, 0.13182590420531197), (3.0, 0.0), (0.0, -2.5)]
GRAPHS = [
    [4, [[0, 1, 1], [1, 2, 2], [2, 3, 3], [3, 0, 4], [0, 2, 5]]],
    [5, [[0, 1, 2], [1, 2, 2], [2, 0, 2], [3, 4, 7]]],
    [6, [[0, 1, 7], [0, 2, 3], [1, 2, 1], [1, 3, 2], [2, 3, 8], [3, 4, 5], [4, 5, 2], [3, 5, 4], [2, 5, 9]]],
    [3, []],
    [3, [[0, 1, -4], [1, 2, -1], [0, 2, -2]]],
]

vectors = {
    "mulberry32": [{"seed": s, "values": mulberry(s, 8)} for s in SEEDS],
    "gradientNoise": [{"seed": s, "x": x, "y": y, "value": noise(s, Fraction(x), Fraction(y))} for s in (0, 1, 0xDEADBEEF) for x, y in POINTS],
    "escapeTime": [{"cx": x, "cy": y, "limit": 500, "value": escape(x, y, 500)} for x, y in CS],
    "lifeRPentomino": life_populations([(17, 16), (18, 16), (16, 17), (17, 17), (17, 18)], 64, 200),
    "elementary": [{"rule": r, "width": 33, "rows": automaton(r, 33, 16)} for r in (30, 90, 110, 184, 0, 255)],
    "lorenz": {"t": 1, "state": lorenz(1)},
    "normalCdf": [[z / 4, 0.5 * (1 + math.erf(z / 4 / math.sqrt(2)))] for z in range(-12, 13)],
    "forest": [{"vertices": n, "edges": e, "weight": forest_weight(n, e)} for n, e in GRAPHS],
}
text = json.dumps(vectors, indent=1) + "\n"
path = pathlib.Path(__file__).parent.parent / "fixtures" / "vectors.json"
if "--check" in sys.argv:
    sys.exit(0 if path.read_text() == text else "reference vectors are stale")
path.write_text(text)
