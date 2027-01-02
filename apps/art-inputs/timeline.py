"""Consent-gated assembly of a bounded, mixed-rate synthetic performance."""

from __future__ import annotations

from dataclasses import dataclass
from fractions import Fraction

from art_inputs import Dataset, InputError, closed, integer, number
from art_mapping import parse_graph
from bioart import Grant
from picker import Picker, built_in, features

RATE = 48_000
FPS = (30_000, 1001)
PERFORMANCE_FIELDS = "version frameCount seed mute tracks"
TRACK_FIELDS = "domain fixture channel unit limits smooth timeScale offsetUs holdMs hue"


def track(domain, fixture, channel, unit, limits, *, scale=(1, 1), hold=240, hue=180):
    return {
        "domain": domain, "fixture": fixture, "channel": channel, "unit": unit,
        "limits": list(limits), "smooth": 1, "timeScale": list(scale),
        "offsetUs": 0, "holdMs": hold, "hue": hue,
    }


def default_recipe():
    return {
        "version": 1, "frameCount": 90, "seed": 8311, "mute": False,
        "tracks": [
            track("biosignal", "breathing", 0, "ratio", [0.1, 0.9], scale=(1, 2), hue=164),
            track("motion", "gesture", 0, "m", [-1, 1], scale=(3, 1), hue=230),
            track("atmospheric", "storm-front-wind", 0, "m/s", [-9, 7], scale=(1, 28000), hue=33),
            track("earth", "tide", 0, "m", [-1.3, 1.3], scale=(1, 2), hue=199),
            track("earth", "seismic", 0, "m", [-1, 1], scale=(2, 1), hold=140, hue=321),
            track("earth", "spectral-sky", 1, "ratio", [0, 1], scale=(1, 4), hue=260),
            track("signal", "long-spectrum", 0, "Hz", [0, 100], scale=(3, 1), hold=630, hue=84),
            track("abstract", "network", 0, "1", [0, 1], scale=(2, 1), hue=289),
        ],
    }


def sample_boundaries(count):
    return tuple(i * RATE * FPS[1] // FPS[0] for i in range(count + 1))


def _ceil(value):
    return -(-value.numerator // value.denominator)


def _sample_at(local_us, audio_clock):
    return _ceil(local_us * audio_clock / 1_000_000)


@dataclass(frozen=True)
class LocalFixture:
    dataset: Dataset
    grant: Grant


@dataclass(frozen=True)
class Reading:
    observation: int
    available: int
    ordinal: int
    value: int | None
    uncertainty: int | None
    status: str


def _normalized_channel(lo, hi, smooth):
    return parse_graph({"version": 1, "controls": [{
        "id": "amplitude", "target": "geometry", "unit": "normalized",
        "rationale": "feature-colour-geometry-and-resonance", "association": "expressive",
        "steps": [{"op": "normalize", "settings": [lo, hi]}]
        + ([{"op": "mean", "settings": [smooth]}] if smooth > 1 else []),
        "limit": [0, 1], "seed": 0, "gap": "mask", "locked": None,
    }]})


def _parse_track(value):
    item = closed(value, TRACK_FIELDS)
    if any(type(item[key]) is not str or len(item[key]) > 48 for key in ("domain", "fixture", "unit")):
        raise InputError("invalid_track_labels")
    channel = integer(item["channel"], 0, 15)
    lo, hi = _pair(item["limits"], number, "track_limits")
    if hi <= lo:
        raise InputError("track_limits")
    scale = Fraction(*_pair(item["timeScale"], lambda n: integer(n, 1, 1_000_000), "track_time_scale"))
    return (
        channel, _normalized_channel(lo, hi, integer(item["smooth"], 1, 8)), scale,
        integer(item["offsetUs"], 0, 3_000_000), integer(item["holdMs"], 10, 5000),
        integer(item["hue"], 0, 359),
    )


def _pair(values, convert, reason):
    if type(values) is not list or len(values) != 2:
        raise InputError(reason)
    return tuple(convert(value) for value in values)


def _readings(dataset, channel, points, scale, offset):
    timed = dataset.kind in {"series", "events"}
    source = features(dataset, channel)
    start = source[0].at_us
    for i, point in enumerate(points):
        # Even if the smoothing window contains earlier observations, its output belongs
        # to the current source index. A gap must not acquire its neighbours' values.
        observation = Fraction(point.at_us - start) * scale + offset
        available = observation
        support = point.influence or (i,)
        if timed:
            received = max(dataset.payload[j].arrived_us for j in (*support, i))
            available = max(available, Fraction(received - start) * scale + offset)
        status = source[i].status
        fresh_support = all(source[j].status != "stale" for j in support)
        value = point.value if status in {"value", "estimated"} and fresh_support else None
        uncertainty = point.uncertainty if value is not None else None
        state = (
            "stale" if status == "stale"
            else "missing" if value is None
            else "estimated" if status == "estimated" or point.status == "estimated"
            else "clipped" if point.status == "clipped"
            else "defined"
        )
        yield Reading(
            _sample_at(observation, RATE),
            _sample_at(available, RATE),
            i,
            None if value is None else round(value * 1000),
            None if uncertainty is None else min(1000, round(uncertainty * 1000)),
            state,
        )


def _tiles(readings, samples, hold_ms):
    ordered = iter(sorted(readings, key=lambda row: (row.available, row.ordinal)))
    pending, active = next(ordered, None), None
    hold = hold_ms * RATE // 1000
    for sample in samples:
        while pending is not None and pending.available <= sample:
            # A delayed older reading cannot overwrite a more recent admitted one.
            if active is None or pending.ordinal > active.ordinal:
                active = pending
            pending = next(ordered, None)
        if active is None:
            yield {"state": "awaiting", "value": None, "uncertainty": None}
        elif active.value is not None and sample - active.observation >= hold:
            yield {"state": "stale", "value": None, "uncertainty": None}
        else:
            yield {"state": active.status, "value": active.value, "uncertainty": active.uncertainty}


def compile_track(item, dataset, picker, samples, now_us):
    channel, graph, scale, offset, hold, hue = _parse_track(item)
    inspection = picker.inspect(now_us)
    if not 0 <= channel < len(inspection["channels"]) or inspection["channels"][channel]["unit"] != item["unit"]:
        raise InputError("performance_unit_mismatch")
    _, points = picker.preview(channel, graph, now_us)
    picker.allow_export("save", now_us, expected_dataset=dataset)
    rows = tuple(_readings(dataset, channel, points["amplitude"], scale, offset))
    panels = list(_tiles(rows, samples, hold))
    report = {
        "basis": inspection["timeBasis"],
        "clockErrorUs": inspection["clockErrorUs"],
        "presentationClockErrorUs": None if inspection["clockErrorUs"] is None
        else _ceil(inspection["clockErrorUs"] * scale),
        "normalizedUnit": item["unit"],
        "timeScale": [scale.numerator, scale.denominator],
        "holdMs": hold,
        "largestAvailabilityLagSamples": max((row.available - row.observation for row in rows), default=0),
        "stateCounts": {state: sum(tile["state"] == state for tile in panels)
                        for state in ("defined", "estimated", "clipped", "stale", "missing", "awaiting")},
    }
    return panels, hue, report


def assemble(recipe, *, replacement=None):
    """Build an original fixture plan. Only normalized, frame-quantized controls leave it."""
    config = closed(recipe, PERFORMANCE_FIELDS)
    integer(config["version"], 1, 1)
    count = integer(config["frameCount"], 10, 180)
    if count % 5:
        raise InputError("nonintegral_av_duration")
    seed = integer(config["seed"], 0, 0x7FFFFFFF)
    tracks = config["tracks"]
    if type(config["mute"]) is not bool or type(tracks) is not list or not 1 <= len(tracks) <= 8:
        raise InputError("invalid_performance_recipe")
    if replacement is not None and not isinstance(replacement, LocalFixture):
        raise InputError("performance_local_grant_required")
    boundaries = sample_boundaries(count)
    columns, hues, reports = [], [], []
    for i, item in enumerate(tracks):
        _parse_track(item)
        local = replacement if i == 0 else None
        dataset = local.dataset if local is not None else built_in(item["domain"], item["fixture"])
        picker = Picker("offline-artist")
        grant = local.grant if local is not None else Grant(
            "offline-artist", "synthetic-score", dataset.source.id, 1, 1000,
            frozenset({"preview", "derive", "save"}),
        )
        picker.select(dataset, grant, "synthetic-score", 0)
        try:
            values, hue, report = compile_track(item, dataset, picker, boundaries[:-1], 0)
        finally:
            picker.forget()
        columns.append(values)
        hues.append(hue)
        reports.append(report)
    return {
        "version": 1, "evidenceClass": "synthetic", "clock": {"rate": RATE, "fps": list(FPS), "frames": count},
        "seed": seed, "mute": config["mute"], "hues": hues, "reports": reports,
        "timeline": [{"sample": at, "tiles": tiles}
                     for at, tiles in zip(boundaries[:-1], zip(*columns, strict=True), strict=True)],
    }
