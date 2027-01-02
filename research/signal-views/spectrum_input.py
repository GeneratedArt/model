"""A timestamped spectrum adapter for original, regularly sampled offline fixtures."""

from art_inputs import InputError
from fixture_inputs import reading, series
from signal_views import spectral_cues, stft


def spectral_track(data, channel, window, stride):
    """Expose the selected peak and fixed-scale strength only after its full window arrives."""
    if (
        data.evidence_class != "synthetic"
        or data.kind != "series"
        or data.rate_hz is None
        or type(channel) is not int
        or not 0 <= channel < len(data.channels)
    ):
        raise InputError("spectral_fixture_required")
    rows = data.payload
    samples = tuple(
        row.sample.value[channel]
        if row.sample.status in {"value", "estimated"} and row.sample.value is not None
        else None
        for row in rows
    )
    times = tuple(row.at_us for row in rows)
    frames = tuple(stft(samples, times, data.rate_hz, window, stride, remove_dc=True))
    output = []
    for i, (frame, cue) in enumerate(zip(frames, spectral_cues(frames, 0), strict=True)):
        start = i * stride
        available = max(row.arrived_us for row in rows[start : start + window])
        if frame.power is None:
            data_row = reading(None, "missing")
        elif cue.source_peak_hz is None:
            data_row = reading((0, 0), "estimated", 0)
        else:
            strength = min(1.0, 2 * max(frame.power[1:-1], default=0.0) ** 0.5)
            data_row = reading((cue.source_peak_hz, strength), "estimated", 0)
            # Peak-bin resolution plus the largest input measurement uncertainty.
            data_row["uncertainty"] = [
                frame.bin_hz / 2,
                min(1.0, 2 * max(row.sample.uncertainty[channel]
                                 for row in rows[start : start + window])),
            ]
        output.append({"atUs": frame.center_us, "arrivedUs": max(frame.end_us, available), **data_row})
    result = series(
        f"original-spectrum-{window}", ("Hz", "ratio"), [None] * len(output),
        times=[row["atUs"] for row in output], mode="average",
    )
    result["data"] = output
    result["source"]["clockErrorUs"] = data.source.estimated_error_us
    # Derived output never inherits broader publication rights.
    result["source"]["rights"] = data.source.rights
    return result
