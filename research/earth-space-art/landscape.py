"""Local fields with explicit band order, axis direction, mask and scan timing."""

from dataclasses import dataclass

from art_inputs import InputError, choice, decode, integer, number
from earth_space_study import fixtures, scan
from study_render import Mark


@dataclass(frozen=True)
class FieldProfile:
    bands: tuple[str, ...]
    units: tuple[str, ...]
    fixed_bounds: tuple[tuple[float, float], ...]
    cell_pitch_m: float
    datum: str
    source_id: str


@dataclass(frozen=True)
class Landscape:
    marks: tuple[Mark, ...]
    slots: tuple[int, ...]
    layer: str
    time_basis: str
    masked_cells: int
    peak_uncertainty: float | None = None


PROFILES = {
    "depth": FieldProfile(("depth",), ("m",), ((0, 80),), 4, "imaginary-shelf-positive-down", "shelf-relief"),
    "canopy": FieldProfile(("soil-moisture", "canopy-light", "sound-level"), ("ratio", "lx", "dB"),
                           ((0, 0.5), (10_000, 40_000), (30, 55)), 2, "imaginary-canopy-plane", "canopy-grid"),
    "spectral-sky": FieldProfile(("short-band", "middle-band", "long-band"), ("ratio",) * 3,
                                 ((0, 1),) * 3, 1, "imaginary-camera-plane", "spectral-scan"),
}


def scan_field(dataset, name, band, *, band_order, datum, reverse=False):
    profile = PROFILES[choice(name, PROFILES, "earth_study")]
    if (tuple(band_order) != profile.bands or datum != profile.datum
        or tuple(c.normalized_unit for c in dataset.channels) != profile.units
        or dataset.source.id != profile.source_id):
        raise InputError("field_semantics")
    channel = profile.bands.index(choice(band, profile.bands, "field_band"))
    floor, ceiling = profile.fixed_bounds[channel]
    cues = scan(dataset, channel, frame="fixture-grid-v1", cell_pitch_m=profile.cell_pitch_m,
                positive_depth=name == "depth", reverse=reverse, step_us=120_000)
    height, width = dataset.payload[0]
    marks = []
    for cue in cues:
        y, x = divmod(cue.index, width)
        value = cue.value if cue.status in {"value", "estimated"} else None
        level = None if value is None else max(0, min(1, (value - floor) / (ceiling - floor)))
        marks.append(Mark((x + 0.5) / width, (y + 0.5) / height, level, (2 * x + 1) / width - 1,
                          0.18 if name == "canopy" else 0.02))
    errors = [cue.uncertainty for cue in cues if cue.uncertainty is not None]
    return Landscape(tuple(marks), tuple(cue.index for cue in cues), band, "ordered-cell-scan",
                     sum(m.level is None for m in marks), max(errors, default=None))


def _series_marks(dataset, name):
    channel = 0
    count = len(dataset.payload)
    marks = []
    for i, row in enumerate(dataset.payload):
        sample = row.sample.value
        if sample is None:
            marks.append(Mark(i / (count - 1), 0.5, None))
            continue
        if name == "tide":
            displacement, period, east, north, salinity, turbidity = sample
            y = 0.5 - displacement / 4
            pan = max(-1, min(1, east + 0.1 * north))
            level = min(1, max(0, (period - 5) / 4))
            texture = min(1, turbidity / 12)
            motion = salinity / 28
        elif name == "seismic":
            x, vertical, cross = sample
            y = 0.5 - vertical / 2
            pan = max(-1, min(1, x))
            level = min(1, abs(x) + abs(cross))
            texture = 0.2
            motion = cross
        else:
            y = 0.7 - sample[channel] * 0.5
            pan, level, texture, motion = 0, sample[channel], 0, 0
        marks.append(Mark(i / (count - 1), y, level, pan, texture, motion=motion))
    return Landscape(tuple(marks), tuple(range(count)), name, "compressed-sample-order",
                     sum(m.level is None for m in marks))


def terrain(name, band=None, *, reverse=False):
    items = fixtures()
    key = choice(name, items, "earth_study")
    dataset = decode(items[key])
    if key not in PROFILES:
        if band is not None or reverse:
            raise InputError("field_option_not_applicable")
        return _series_marks(dataset, key)
    profile = PROFILES[key]
    return scan_field(dataset, key, band or profile.bands[0], band_order=profile.bands,
                      datum=profile.datum, reverse=reverse)
