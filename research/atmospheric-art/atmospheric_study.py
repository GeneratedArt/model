"""Original station-day scenarios with declared scientific units."""

from math import cos, pi, radians, sin

from art_inputs import InputError, number
from fixture_inputs import reading, series


def vector_from(speed, direction):
    speed = number(speed, 300)
    if speed < 0:
        raise InputError("invalid_wind_speed")
    if speed == 0:
        return 0.0, 0.0, None
    azimuth = number(direction) % 360
    return -speed * sin(radians(azimuth)), -speed * cos(radians(azimuth)), azimuth


def gauge_increments(values):
    rows = []
    previous = None
    for value in values:
        if value is not None:
            value = number(value)
            if value < 0:
                raise InputError("invalid_precipitation")
        if value is None or previous is None:
            rows.append(("missing", None))
        elif value < previous:
            rows.append(("reset", None))
        else:
            rows.append(("value", value - previous))
        previous = value
    return tuple(rows)


def fixtures():
    result = {}
    for mode in ("clear-day", "storm-front"):
        storm = mode == "storm-front"
        values = []
        winds = []
        for i in range(48):
            daylight = max(0, -cos(2 * pi * i / 48))
            front = max(0, 1 - abs(i - 26) / 7) if storm else 0
            values.append(
                reading(
                    (
                        16 + daylight * 8 - 5 * front,
                        0.55 + 0.3 * front,
                        1012 - 14 * front,
                        daylight * 70000 * (1 - 0.82 * front),
                        0.18 + 0.7 * front,
                        17 + 11 * front,
                        430 + 12 * front,
                    )
                )
            )
            direction = (350 + i * 2 + 160 * front) % 360
            winds.append(vector_from(3 + 12 * front, direction)[:2])
        values[11] = reading(values[11]["value"], "stale")
        values[34] = reading(None, "missing")
        result[mode] = series(
            mode,
            ("C", "ratio", "hPa", "lx", "ratio", "ug/m3", "ppm"),
            values,
            spacing_us=1_800_000_000,
            domain="atmospheric",
        )
        result[mode + "-wind"] = series(
            mode + "-wind",
            ("m/s", "m/s"),
            winds,
            spacing_us=1_800_000_000,
            domain="atmospheric",
        )
        result[mode + "-rain"] = series(
            mode + "-rain",
            "mm",
            [max(0, min(i - 19, 8)) * 0.5 if storm else 0 for i in range(48)],
            spacing_us=1_800_000_000,
            domain="atmospheric",
            mode="accumulated",
        )
    return result
