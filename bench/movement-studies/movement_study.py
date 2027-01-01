"""Analytic gesture paths, orientation fixtures and gap-preserving spatial sampling."""

from math import cos, dist, hypot, pi, sin, sqrt

from art_inputs import InputError, integer, number
from fixture_inputs import reading, series, source


def fixtures():
    positions = [
        (cos(i * pi / 24), sin(i * pi / 24), 0.22 * sin(i * pi / 12)) for i in range(49)
    ]
    position = series(
        "gesture",
        ("m", "m", "m"),
        positions[:18] + [None] + positions[19:],
        spacing_us=20_000,
        domain="motion",
    )
    acceleration = series(
        "device-acceleration",
        ("m/s2", "m/s2", "m/s2"),
        [(-cos(i * pi / 24), -sin(i * pi / 24), 9.80665) for i in range(49)],
        domain="motion",
    )
    quaternion = series(
        "orientation",
        ("1", "1", "1", "1"),
        [(cos(i * pi / 96), 0, 0, sin(i * pi / 96)) for i in range(49)],
        domain="motion",
    )
    points = source(
        "points",
        "depth-points",
        "ratio",
        [
            {"id": f"point-{i}", "position": list(p), **reading(0.25 + i / 100)}
            for i, p in enumerate(positions)
        ],
        domain="motion",
        frame="right-handed",
    )
    force = series(
        "force-pad",
        "ratio",
        [abs(sin(i * pi / 24)) for i in range(49)],
        domain="motion",
    )
    gyroscope = series(
        "analytic-angular-velocity",
        ("rad/s", "rad/s", "rad/s"),
        [(0, 0, pi / 4.8)] * 49,
        domain="motion",
    )
    proximity = series(
        "ray-distance",
        "m",
        [reading(None, "missing") if i == 18 else 1.7 - p[2]
         for i, p in enumerate(positions)],
        spacing_us=20_000,
        domain="motion",
    )
    return {
        "gesture": position,
        "acceleration": acceleration,
        "orientation": quaternion,
        "depth-points": points,
        "force": force,
        "gyroscope": gyroscope,
        "proximity": proximity,
    }


def rotate(quaternion, vector):
    w, x, y, z = (number(v, 1) for v in quaternion)
    a, b, c = (number(v) for v in vector)
    norm = sqrt(w * w + x * x + y * y + z * z)
    if abs(norm - 1) > 1e-6:
        raise InputError("invalid_orientation")
    tx, ty, tz = 2 * (y * c - z * b), 2 * (z * a - x * c), 2 * (x * b - y * a)
    return (
        a + w * tx + y * tz - z * ty,
        b + w * ty + z * tx - x * tz,
        c + w * tz + x * ty - y * tx,
    )


def segments(dataset):
    if (
        dataset.kind != "series"
        or len(dataset.channels) != 3
        or any(c.dimension != "length" for c in dataset.channels)
    ):
        raise InputError("gesture_shape")
    groups, current = [], []
    for sample in dataset.payload:
        point = sample.sample.value
        if point is None or sample.sample.status == "stale":
            if current:
                groups.append(tuple(current))
                current = []
        else:
            current.append((sample.at_us, point))
    if current:
        groups.append(tuple(current))
    return tuple(groups)


def sample_distance(group, count):
    count = integer(count, 2, 1024)
    if len(group) < 2:
        return tuple(group)
    lengths = [0.0]
    for (_, a), (_, b) in zip(group, group[1:]):
        lengths.append(lengths[-1] + dist(a, b))
    if lengths[-1] == 0:
        return (group[0],)
    results, j = [], 1
    for i in range(count):
        d = lengths[-1] * i / (count - 1)
        while j < len(lengths) - 1 and (lengths[j] < d or lengths[j] == lengths[j - 1]):
            j += 1
        a, b = group[j - 1], group[j]
        p = (
            0
            if lengths[j] == lengths[j - 1]
            else (d - lengths[j - 1]) / (lengths[j] - lengths[j - 1])
        )
        results.append(
            (
                round(a[0] + p * (b[0] - a[0])),
                tuple(x + (y - x) * p for x, y in zip(a[1], b[1])),
            )
        )
    return tuple(results)


def turn_controls(group, scale=1):
    if scale <= 0:
        raise InputError("motion_time_scale")
    return tuple(
        (
            round(b[0] * scale),
            dist(a[1], b[1]) / (scale * (b[0] - a[0]) / 1_000_000),
            min(1.0, hypot(b[1][0], b[1][1])),
        )
        for a, b in zip(group, group[1:])
    )
