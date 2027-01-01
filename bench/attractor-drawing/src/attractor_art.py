"""Weighted flame exposure and independent integrated paths."""

from array import array
from dataclasses import dataclass
import math
import random
import struct

from art_support import bounded, digest, integer

U64 = (1 << 64) - 1


@dataclass(frozen=True)
class FlameMap:
    affine: tuple[float, float, float, float, float, float]
    weight: float
    variation: str = "linear"


@dataclass(frozen=True)
class Flame:
    maps: tuple[FlameMap, ...]
    seed: int
    samples: int
    warmup: int = 32
    lanes: int = 4
    width: int = 192
    height: int = 144
    crop: tuple[float, float, float, float] = (-1.35, -1.02, 1.35, 1.02)


def _flame(spec):
    integer(spec.seed, 0, 0xFFFFFFFF, "flame_seed")
    integer(spec.samples, 1, 1_000_000, "flame_samples")
    integer(spec.warmup, 0, 1024, "flame_warmup")
    integer(spec.lanes, 1, min(32, spec.samples), "flame_lanes")
    integer(spec.width, 8, 512, "flame_width")
    integer(spec.height, 8, 512, "flame_height")
    left, top, right, bottom = (bounded(n, -16, 16, "flame_crop") for n in spec.crop)
    if right <= left or bottom <= top or not 1 <= len(spec.maps) <= 16:
        raise ValueError("flame_geometry")
    weights = []
    for transform in spec.maps:
        a, b, c, d, e, f = (
            bounded(n, -2, 2, "flame_transform") for n in transform.affine
        )
        # The largest singular value bounds the affine map's radial growth. All
        # variations below preserve or decrease radius, but may expand locally.
        norm = math.sqrt(
            (
                a * a
                + b * b
                + c * c
                + d * d
                + math.hypot(a * a + b * b - c * c - d * d, 2 * (a * c + b * d))
            )
            / 2
        )
        if norm > 0.96 or transform.variation not in ("linear", "swirl", "sinusoidal"):
            raise ValueError("flame_radial_bound")
        weights.append(bounded(transform.weight, 0, 100, "flame_weight"))
    if sum(weights) == 0:
        raise ValueError("flame_weight")
    return weights


def _step(point, transform):
    x, y = point
    a, b, c, d, e, f = transform.affine
    u, v = a * x + b * y + e, c * x + d * y + f
    if transform.variation == "sinusoidal":
        return math.sin(u), math.sin(v)
    if transform.variation == "swirl":
        s, c = math.sin(u * u + v * v), math.cos(u * u + v * v)
        return u * s - v * c, u * c + v * s
    return u, v


def lane_samples(spec, lane):
    weights = _flame(spec)
    integer(lane, 0, spec.lanes - 1, "flame_lane")
    pick = random.Random((spec.seed << 16) ^ (lane * 31337) ^ 0x36E1)
    start = random.Random((spec.seed << 16) ^ (lane * 31337) ^ 0x9C47)
    point = start.uniform(-1, 1), start.uniform(-1, 1)
    count = (spec.samples + spec.lanes - 1 - lane) // spec.lanes
    for i, index in enumerate(
        pick.choices(range(len(weights)), weights, k=count + spec.warmup)
    ):
        point = _step(point, spec.maps[index])
        if i >= spec.warmup:
            yield point, index


def _lane_density(spec, lane):
    size = spec.width * spec.height
    counts, ink = array("Q", [0]) * size, array("Q", [0]) * size
    left, top, right, bottom = spec.crop
    for (x, y), index in lane_samples(spec, lane):
        u, v = (
            int((x - left) / (right - left) * spec.width),
            int((y - top) / (bottom - top) * spec.height),
        )
        if (
            left <= x < right
            and top <= y < bottom
            and u < spec.width
            and v < spec.height
        ):
            offset = v * spec.width + u
            counts[offset] += 1
            ink[offset] += index
    return counts, ink


def reduce_density(target, source):
    if len(target) != len(source) or target.typecode != "Q" or source.typecode != "Q":
        raise ValueError("density_extent")
    if any(a > U64 - b for a, b in zip(target, source, strict=True)):
        raise ValueError("density_overflow")
    for i, value in enumerate(source):
        target[i] += value


def flame_density(spec, order=None):
    _flame(spec)
    lanes = tuple(range(spec.lanes)) if order is None else tuple(order)
    if sorted(lanes) != list(range(spec.lanes)):
        raise ValueError("flame_schedule")
    counts, ink = (array("Q", [0]) * (spec.width * spec.height) for _ in range(2))
    for lane in lanes:
        hits, colour = _lane_density(spec, lane)
        reduce_density(counts, hits)
        reduce_density(ink, colour)
    return counts, ink


def density_identity(counts, ink):
    return digest([list(counts), list(ink)])


def flame_exposure(counts, ink, map_count, exposure=1, opacity=1):
    integer(map_count, 1, 16, "map_count")
    bounded(exposure, 0.1, 8, "flame_exposure")
    bounded(opacity, 0, 1, "flame_opacity")
    if len(counts) != len(ink):
        raise ValueError("density_extent")
    peak = max(counts, default=0)
    return [
        (
            exposure * math.log1p(count) / math.log1p(peak) if peak else 0,
            total / (count * max(1, map_count - 1)) if count else 0,
            opacity if count else 0,
        )
        for count, total in zip(counts, ink, strict=True)
    ]


def henon(initial, a, b, count, burn=0):
    bounded(a, 0.2, 1.6, "henon_a")
    bounded(b, 0, 0.4, "henon_b")
    integer(count, 1, 250_000, "henon_count")
    integer(burn, 0, 10000, "henon_burn")
    x, y = (bounded(v, -2, 2, "henon_origin") for v in initial)
    result = []
    for i in range(count + burn):
        x, y = 1 - a * x * x + y, b * x
        if not math.isfinite(x) or abs(x) > 16:
            raise ValueError("henon_escaped")
        if i >= burn:
            result.append((x, y))
    return result


def lorenz(initial, dt, count, burn=0, stride=1, precision="f64"):
    bounded(dt, 0.0001, 0.02, "lorenz_step")
    integer(count, 1, 120_000, "lorenz_count")
    integer(burn, 0, 20_000, "lorenz_burn")
    integer(stride, 1, 32, "lorenz_stride")
    if count * stride + burn > 600_000 or precision not in ("f32-state", "f64"):
        raise ValueError("lorenz_work_budget")
    state = tuple(bounded(v, -100, 100, "lorenz_origin") for v in initial)
    result = []

    def velocity(p):
        x, y, z = p
        return 10 * (y - x), x * (28 - z) - y, x * y - 8 * z / 3

    def add(p, k, factor):
        return tuple(v + factor * d for v, d in zip(p, k, strict=True))

    for tick in range(burn + count * stride):
        if tick >= burn and (tick - burn) % stride == 0:
            result.append(state)
        a = velocity(state)
        b = velocity(add(state, a, dt / 2))
        c = velocity(add(state, b, dt / 2))
        d = velocity(add(state, c, dt))
        state = tuple(
            v + dt * (p + 2 * q + 2 * r + s) / 6
            for v, p, q, r, s in zip(state, a, b, c, d, strict=True)
        )
        if any(not math.isfinite(v) or abs(v) > 128 for v in state):
            raise ValueError("lorenz_escaped")
        if precision == "f32-state":
            state = struct.unpack("=fff", struct.pack("=fff", *state))
    return result


def ribbon(points, thickness):
    bounded(thickness, 0.001, 3, "ribbon_thickness")
    integer(len(points), 2, 120_000, "ribbon_count")

    def unit(v):
        length = math.hypot(*v)
        if not math.isfinite(length) or length < 1e-10:
            raise ValueError("degenerate_ribbon")
        return tuple(n / length for n in v)

    normal = None
    mesh = []
    for i, center in enumerate(points):
        first, last = points[max(0, i - 1)], points[min(len(points) - 1, i + 1)]
        tangent = unit(tuple(b - a for a, b in zip(first, last, strict=True)))

        def reject(v):
            dot = sum(x * y for x, y in zip(v, tangent, strict=True))
            return tuple(x - dot * y for x, y in zip(v, tangent, strict=True))

        candidate = None if normal is None else reject(normal)
        if candidate is None or math.hypot(*candidate) < 1e-8:
            axis = min(range(3), key=lambda k: abs(tangent[k]))
            candidate = reject(tuple(int(k == axis) for k in range(3)))
        normal = unit(candidate)
        mesh.append(
            tuple(
                tuple(
                    p + sign * n * thickness / 2
                    for p, n in zip(center, normal, strict=True)
                )
                for sign in (-1, 1)
            )
        )
    return mesh
