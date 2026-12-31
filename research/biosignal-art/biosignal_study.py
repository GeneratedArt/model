"""Original analytic signals for portrait controls. No recordings or medical interpretation."""

from math import cos, pi, sin

from bioart import quantize_private
from fixture_inputs import reading, series


def fixtures():
    intervals = [0]
    for i in range(1, 24):
        intervals.append(intervals[-1] + 700_000 + round(70_000 * sin(i * 0.63)))
    pulse = series(
        "pulse-interval",
        "ms",
        [None] + [(b - a) / 1000 for a, b in zip(intervals, intervals[1:])],
        times=intervals,
        domain="biological",
        mode="interval",
    )
    breath = [0.5 + 0.36 * sin(2 * pi * i / 24) for i in range(64)]
    breathing = series(
        "breathing-envelope",
        "ratio",
        breath[:27] + [None] + breath[28:],
        domain="biological",
        mode="instant",
    )
    conductance = series(
        "conductance-trend",
        "uS",
        [2 + i * 0.013 + 0.45 * cos(i * 0.07) for i in range(64)],
        domain="biological",
        mode="average",
    )
    band = [
        reading((1 + 0.3 * cos(i * 0.2), 0.6 + 0.2 * sin(i * 0.3))) for i in range(64)
    ]
    band[5] = reading(None, "invalid")
    band[16] = reading(None, "censored")
    bands = series(
        "band-power", ("uV2", "uV2"), band, domain="biological", mode="average"
    )
    return {
        "pulse": pulse,
        "breathing": breathing,
        "conductance": conductance,
        "band-power": bands,
    }


def coarse_breathing_score():
    # The release example is a many-to-one score with no original event timestamps.
    signal = [0.5 + 0.36 * sin(2 * pi * i / 24) for i in range(64)]
    return quantize_private(signal)
