"""Analytic wave geometry and the independently calculated presentation clock."""

from dataclasses import dataclass
import math


class Refusal(ValueError):
    """Stable rule code."""


def integer(value, low, high, code="integer_range"):
    if type(value) is not int or not low <= value <= high:
        raise Refusal(code)
    return value


def bounded(value, low, high, code="number_range"):
    if type(value) not in (int, float) or not low <= value <= high:
        raise Refusal(code)
    return float(value)


@dataclass(frozen=True)
class Clock:
    rate: int
    numerator: int = 30_000
    denominator: int = 1001

    def __post_init__(self):
        if self.rate not in {44_100, 48_000}:
            raise Refusal("sample_rate")
        integer(self.numerator, 1, 120_000)
        integer(self.denominator, 1, 5000)
        if not 1 <= self.numerator / self.denominator <= 120:
            raise Refusal("frame_rate")

    def sample(self, frame: int) -> int:
        return (
            integer(frame, 0, 10_000_000)
            * self.rate
            * self.denominator
            // self.numerator
        )

    def frames_for(self, samples: int) -> int:
        integer(samples, 0, self.rate * 30)
        q = self.rate * self.denominator
        return (samples * self.numerator + q - 1) // q


@dataclass(frozen=True)
class Study:
    clock: Clock
    x: int
    y: int
    target_y: int
    phase_per_mille: int
    damping_per_mille: int
    cue: int
    ramp: int

    def __post_init__(self):
        for ratio in (self.x, self.y, self.target_y):
            integer(ratio, 1, 12, "ratio_limit")
        integer(self.phase_per_mille, -1000, 1000)
        integer(self.damping_per_mille, 0, 999)
        integer(self.cue, 0, 30 * self.clock.rate)
        integer(self.ramp, 1, self.clock.rate)

    @classmethod
    def from_report(cls, report, clock):
        if (
            type(report) is not dict
            or report.get("version") != 1
            or report.get("evidenceClass") != "synthetic"
            or report.get("sampleRate") != clock.rate
            or report.get("baseHz") != 132
            or type(report.get("ratio")) is not list
            or len(report["ratio"]) != 2
            or type(report.get("cue")) is not dict
            or set(report["cue"]) != {"sample", "ramp"}
        ):
            raise Refusal("study_report")
        return cls(
            clock,
            *report["ratio"],
            report.get("targetY"),
            report.get("phasePerMille"),
            report.get("dampingPerMille"),
            report["cue"]["sample"],
            report["cue"]["ramp"],
        )

    def phase(self, sample: int) -> tuple[float, float]:
        at = integer(sample, 0, 30 * self.clock.rate)
        after = max(0, at - self.cue)
        ramped = min(self.ramp, after)
        # Exact sum of the preceding integer sample frequencies through the linear ramp.
        adjustment = (self.target_y - self.y) * (
            ramped * (ramped - 1) / (2 * self.ramp) + after - ramped
        )
        return (
            self.x * at / self.clock.rate,
            (self.y * at + adjustment) / self.clock.rate + self.phase_per_mille / 1000,
        )

    def gesture(self, sample: int, damped=False):
        a, b = self.phase(sample)
        envelope = (
            math.exp(
                -5 * (1 - self.damping_per_mille / 1000) * sample / self.clock.rate
            )
            if damped
            else 1.0
        )
        return envelope * math.sin(math.tau * a), envelope * math.sin(math.tau * b)


def lissajous(t, x, y, phase):
    return math.sin(math.tau * x * t), math.sin(math.tau * (y * t + phase))


def harmonograph(t, x, y, phase, damping):
    e = math.exp(-bounded(damping, 0, 24) * bounded(t, 0, 12))
    a, b = lissajous(t, x, y, phase)
    return e * (0.82 * a + 0.18 * math.sin(math.tau * (y * t + 0.11))), e * (
        0.8 * b + 0.2 * math.cos(math.tau * x * t)
    )


def adaptive(curve, duration, fastest, tolerance=0.0008):
    bounded(duration, 0.001, 12)
    bounded(tolerance, 1e-5, 0.05)
    integer(fastest, 1, 24)
    coarse = max(8, math.ceil(8 * fastest * duration))
    if coarse > 2048:
        raise Refusal("curve_seed_budget")
    output = [curve(0)]

    def split(t0, a, t1, b, depth=0):
        m = (t0 + t1) / 2
        p = curve(m)
        error = math.dist(p, ((a[0] + b[0]) / 2, (a[1] + b[1]) / 2))
        if error > tolerance:
            if depth >= 10 or len(output) > 16_384:
                raise Refusal("curve_subdivision_budget")
            split(t0, a, m, p, depth + 1)
            split(m, p, t1, b, depth + 1)
        elif len(output) >= 16_384:
            raise Refusal("curve_subdivision_budget")
        else:
            output.append(b)

    for i in range(1, coarse + 1):
        a, b = duration * (i - 1) / coarse, duration * i / coarse
        split(a, output[-1], b, curve(b))
    return tuple(output)


def standing(m, n, x, y):
    """One prescribed mode of an ideal fixed-edge rectangle scaled to the unit square."""
    integer(m, 1, 12)
    integer(n, 1, 12)
    bounded(x, 0, 1)
    bounded(y, 0, 1)
    return math.sin(math.pi * m * x) * math.sin(math.pi * n * y)


def nodal_segments(field, cells=52):
    integer(cells, 8, 128)
    grid = [
        [bounded(field(x / cells, y / cells), -4, 4) for x in range(cells + 1)]
        for y in range(cells + 1)
    ]
    if not any(abs(v) > 1e-10 for row in grid for v in row):
        raise Refusal("blank_nodal_field")
    output = []
    for y in range(cells):
        for x in range(cells):
            positions = [(x, y), (x + 1, y), (x + 1, y + 1), (x, y + 1)]
            values = [grid[j][i] for i, j in positions]
            cuts = []
            for side in range(4):
                next_side = (side + 1) % 4
                a, b = values[side], values[next_side]
                if (a < 0) == (b < 0):
                    continue
                p, q = positions[side], positions[next_side]
                t = a / (a - b)
                cuts.append(tuple((p[i] + t * (q[i] - p[i])) / cells for i in range(2)))
            if len(cuts) == 2:
                output.append(tuple(cuts))
            if len(cuts) == 4:
                center = field((x + 0.5) / cells, (y + 0.5) / cells)
                if (center < 0) == (values[0] < 0):
                    output.extend(((cuts[0], cuts[1]), (cuts[2], cuts[3])))
                else:
                    output.extend(((cuts[3], cuts[0]), (cuts[1], cuts[2])))
    return tuple(output)


def grating(x, y, cx, cy, phase, pixel_width, pixel_height):
    for frequency in (cx, cy):
        bounded(frequency, -2048, 2048)
    bounded(pixel_width, 1 / 8192, 1)
    bounded(pixel_height, 1 / 8192, 1)

    def sinc(v):
        return 1.0 if v == 0 else math.sin(math.pi * v) / (math.pi * v)

    sx, sy = cx * pixel_width, cy * pixel_height
    amplitude = sinc(sx) * sinc(sy)
    return math.cos(math.tau * (cx * x + cy * y + phase)) * amplitude, max(
        abs(sx), abs(sy)
    ) >= 0.5


def interference(x, y, width, height, phase):
    a, aa = grating(x, y, 15, 2, phase, 1 / width, 1 / height)
    b, ab = grating(x, y, 13, -2, -phase, 1 / width, 1 / height)
    return (a + b) / 2, aa or ab


def contrast_report(readings, clock):
    if not readings or len(readings) > 3600:
        raise Refusal("contrast_budget")
    for value in readings:
        bounded(value, 0, 1)
    changes = [
        i for i, (a, b) in enumerate(zip(readings, readings[1:]), 1) if abs(a - b) > 0.1
    ]
    suspicious = 0
    start = 0
    for end, frame in enumerate(changes):
        while clock.sample(frame) - clock.sample(changes[start]) > clock.rate:
            start += 1
        suspicious = max(suspicious, end - start + 1)
    return {
        "highContrastChangesInOneSecond": suspicious,
        "status": "review-required",
        "method": "sampled mean luminance proxy",
    }
