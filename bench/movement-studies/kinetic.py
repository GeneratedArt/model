"""One gesture, several local geometric and acoustic presentations."""

from bisect import bisect_left
from math import acos, dist

from art_inputs import InputError, choice, decode, integer, number
from movement_study import fixtures, sample_distance, segments
from study_render import Mark


def position_at(groups, time_us):
    t = integer(time_us)
    for group in groups:
        if group[0][0] <= t <= group[-1][0]:
            right = bisect_left(group, t, key=lambda row: row[0])
            end, b = group[right]
            if end == t:
                return b
            start, a = group[right - 1]
            progress = (t - start) / (end - start)
            return tuple(x + progress * (y - x) for x, y in zip(a, b))
    return None


def frame_position(groups, frame, numerator, denominator=1):
    frame = integer(frame, 0, 100_000)
    rate = integer(numerator, 1, 120_000)
    rate_den = integer(denominator, 1, 1_001)
    return position_at(groups, frame * rate_den * 1_000_000 // rate)


def _turn(a, b, c):
    incoming = tuple(q - p for p, q in zip(a, b))
    outgoing = tuple(q - p for p, q in zip(b, c))
    length = dist(a, b) * dist(b, c)
    if length <= 1e-12:
        return 0
    return acos(max(-1, min(1, sum(x * y for x, y in zip(incoming, outgoing)) / length)))


def _display(point, view):
    x, y, z = point
    if view == "mirror":
        x = -x
    if view == "side":
        x, y = z, y
    return 0.5 + 0.32 * x, 0.5 - 0.31 * y


def pressure_signal(dataset, time_us, duration_us):
    """Align the independent pad clock by declared normalized duration."""
    count = len(dataset.payload)
    at = time_us * (count - 1) / duration_us
    left = min(count - 1, int(at))
    right = min(count - 1, left + 1)
    a, b = (dataset.payload[i].sample.value for i in (left, right))
    return None if a is None or b is None else a[0] + (b[0] - a[0]) * (at - left)


def kinetic_marks(name, *, view="front", damping=0.5, reduced_motion=False):
    mode = choice(name, {"chronoplate", "pressure-ribbon", "depth-silhouette", "mobile"}, "movement_study")
    camera = choice(view, {"front", "mirror", "side"}, "movement_view")
    damping = number(damping, 1)
    if damping < 0:
        raise InputError("movement_damping")
    original = fixtures()
    motion = decode(original["gesture"])
    pressure = decode(original["force"])
    groups = segments(motion)
    if mode == "depth-silhouette":
        shape = decode(original["depth-points"])
        return tuple(
            Mark(*_display(point, camera), sample.value[0], note=False)
            for _, point, sample in shape.payload
        )
    trace = []
    if mode == "chronoplate":
        chosen = [time for group in groups for time, _ in sample_distance(group, 16)]
        traces = tuple(
            (time, point)
            for time in sorted(set(chosen + [row.at_us for row in motion.payload if row.sample.value is None]))
            for point in (position_at(groups, time),)
        )
    else:
        traces = tuple((row.at_us, row.sample.value) for row in motion.payload)
    for i, (time, point) in enumerate(traces):
        if point is None:
            trace.append(Mark(time / motion.payload[-1].at_us, 0.93, None))
            continue
        x, y = _display(point, camera)
        if mode == "mobile":
            # A separate construction: radius is inertial framing and the quiet pose is fixed.
            if reduced_motion:
                x, y = _display(groups[0][0][1], camera)
            else:
                x, y = 0.5 + damping * (x - 0.5), 0.5 + damping * (y - 0.5)
        strength = 0.45
        if mode == "pressure-ribbon":
            strength = pressure_signal(pressure, time, motion.payload[-1].at_us)
        if i and i + 1 < len(traces) and traces[i - 1][1] is not None and traces[i + 1][1] is not None:
            a = traces[i - 1][1]
            c = traces[i + 1][1]
            turn = _turn(a, point, c)
        else:
            turn = 0
        tilt = 0 if reduced_motion else (point[2] * 4)
        trace.append(Mark(x, y, strength, max(-1, min(1, point[0])),
                          min(0.7, turn / 2), note=turn > 0.16, motion=tilt))
    return tuple(trace)
