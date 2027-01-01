"""Public toy signal profiles for coarse, consent-gated artwork."""

from math import cos, exp, fsum, pi, sin, sqrt

from art_inputs import InputError, decode
from biosignal_study import fixtures
from fixture_inputs import reading, series


def pulse_controls(interval, block=8):
    """Report beats per minute and adjacent interval variation in seconds."""
    from art_inputs import integer, number

    width = integer(block, 3, 32)
    if interval.kind != "series" or interval.channels[0].dimension != "duration":
        raise InputError("interval_profile")
    groups = []
    for i in range(0, len(interval.payload) - width + 1, width):
        samples = [row.sample for row in interval.payload[i:i + width]]
        if any(sample.value is None or sample.status != "value" for sample in samples):
            groups.append(None)
            continue
        seconds = [number(sample.value[0], 10) for sample in samples]
        if min(seconds) <= 0:
            raise InputError("interval_profile")
        rate = 60 * width / fsum(seconds)
        variation = sqrt(fsum((b - a) ** 2 for a, b in zip(seconds, seconds[1:])) / (width - 1))
        groups.append((rate, variation))
    return tuple(groups)


def portrait_sources():
    prepared = fixtures()
    breathing = prepared["breathing"]
    electrocardio, electroencephalo, labels = [], [], []
    for i in range(128):
        p = (i % 32) / 32
        spike = exp(-((p - 0.39) / 0.040) ** 2)
        return_wave = exp(-((p - 0.68) / 0.15) ** 2)
        pulse = -0.15 + 0.9 * spike + 0.45 * return_wave
        band = 0.4 * cos(i * pi / 6) + 0.18 * sin(i * pi / 3)
        electrocardio.append(reading(pulse))
        electroencephalo.append(reading(band))
        # Two fictional marker classes used as symbols. No nucleotide or gene representation.
        labels.append(reading(float((i // 8 + i // 32) % 4) / 3))
    electrocardio[34] = reading(None, "censored")
    electroencephalo[65] = reading(None, "invalid")
    for item in range(108, 116):
        electroencephalo[item] = reading(0.95, "stale")
    interval = prepared["pulse"]
    groups = pulse_controls(decode(interval), 4)
    if len(groups) != 6:
        raise InputError("interval_fixture_shape")
    # Repeat each feature on a synthetic presentation grid to make the fixture visibly editable.
    rates = [None if pair is None else pair[0] / 60 for pair in groups for _ in range(8)]
    differences = [None if pair is None else pair[1] for pair in groups for _ in range(8)]
    return {
        "breathing": (breathing, (0.0, 1.0)),
        "rate": (series("toy-rate", "Hz", rates, domain="biological", mode="average"), (65.0 / 60, 105.0 / 60)),
        "interval-variability": (series("toy-adjacent-variation", "s", differences, domain="biological", mode="average"), (0.0, 0.08)),
        "conductance": (prepared["conductance"], (0.0, 4.0)),
        "band-summary": (prepared["band-power"], (0.0, 1.8)),
        "ecg-shape": (series("toy-cardiac-shape", "1", electrocardio, spacing_us=4_000, domain="biological"), (-1.0, 1.0)),
        "eeg-shape": (series("toy-oscillator-bands", "1", electroencephalo, spacing_us=4_000, domain="biological"), (-1.0, 1.0)),
        "fictional-marker-track": (series("fictional-symbol-track", "1", labels, domain="biological"), (0.0, 1.0)),
    }
