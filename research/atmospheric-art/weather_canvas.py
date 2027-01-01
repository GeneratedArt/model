"""Compose independently editable weather layers from one simulated station clock."""

from dataclasses import dataclass
from math import hypot

from art_inputs import InputError, choice, decode
from atmospheric_study import fixtures, gauge_increments
from study_render import Mark


@dataclass(frozen=True)
class WeatherTrace:
    marks: tuple[Mark, ...]
    delayed: int
    stale: int
    saturated: int
    gauge_resets: int
    masked_light: int


def weather_marks(weather, wind, gauge, *, lock_wind=False, mute_rain=False):
    if (len(weather.channels) != 7 or len(wind.channels) != 2 or len(gauge.channels) != 1
        or weather.channels[2].dimension != "pressure"
        or weather.channels[3].dimension != "illuminance"
        or any(c.dimension != "speed" for c in wind.channels)
        or gauge.channels[0].dimension != "length" or gauge.channels[0].mode != "accumulated"):
        raise InputError("weather_profile")
    times = tuple(row.at_us for row in weather.payload)
    if len(times) < 2 or times != tuple(row.at_us for row in wind.payload) or times != tuple(row.at_us for row in gauge.payload):
        raise InputError("weather_clock")
    increments = gauge_increments([
        (x.sample.value[0] if x.sample.value is not None else None) for x in gauge.payload
    ])
    marks = []
    previous_pressure = None
    delayed = stale = saturated = masked = 0
    for i, (row, breeze, (rain_state, precip)) in enumerate(zip(weather.payload, wind.payload, increments)):
        sample = row.sample
        is_late = row.arrived_us - row.at_us > 300_000_000
        delayed += is_late
        stale += sample.status == "stale"
        quality = not is_late and sample.status in {"value", "estimated"}
        values = sample.value if quality else None
        light = None if values is None else values[3]
        if light is not None and not 0 <= light <= 70_000:
            saturated += 1
            light = None
        masked += light is None
        pressure = None if values is None else values[2]
        bend = (
            max(-1, min(1, (pressure - previous_pressure) / 300))
            if pressure is not None and previous_pressure is not None else 0
        )
        previous_pressure = pressure
        motion = breeze.sample.value
        east, north = motion if motion is not None and breeze.sample.status == "value" else (0, 0)
        if lock_wind or hypot(east, north) < 0.05:
            east = north = 0
        pan = max(-1, min(1, east / 16))
        grain = 0
        if not mute_rain and rain_state == "value" and precip is not None:
            grain = min(1, precip / 0.001)
        marks.append(Mark(
            i / (len(times) - 1),
            0.48 - 0.19 * pan + 0.15 * bend,
            None if light is None else light / 70_000,
            pan,
            grain,
            motion=max(-1, min(1, north / 16)),
        ))
    return WeatherTrace(tuple(marks), delayed, stale, saturated,
                        sum(state == "reset" for state, _ in increments), masked)


def station(day, *, lock_wind=False, mute_rain=False):
    key = choice(day, {"clear-day", "storm-front"}, "weather_study")
    raw = fixtures()
    weather, winds, gauge = (raw[name] for name in (key, key + "-wind", key + "-rain"))
    if key == "storm-front":
        # A late observation and a rain gauge emptied after the storm.
        weather["data"][29]["arrivedUs"] += 600_000_000
        offset = gauge["data"][33]["value"][0]
        for row in gauge["data"][33:]:
            row["value"][0] -= offset
        weather["data"][22]["value"][3] = 90_000
    return weather_marks(
        decode(weather), decode(winds), decode(gauge), lock_wind=lock_wind, mute_rain=mute_rain
    )
