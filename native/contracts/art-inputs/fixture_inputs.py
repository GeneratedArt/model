"""Small original fixture constructors shared by offline studies and numerical tests."""


def source(
    kind, name, unit, data, *, rate=None, frame=None, domain="abstract", mode="instant"
):
    units = (unit,) if isinstance(unit, str) else unit
    return {
        "version": 1,
        "kind": kind,
        "source": {
            "id": name,
            "class": domain,
            "sensitivity": "synthetic",
            "rights": "fixture-export",
            "measure": "analytic",
            "adapter": "fixture-v1",
            "clockErrorUs": 50,
        },
        "channels": [
            {"unit": u, "calibration": "fixture-v1", "method": "analytic", "mode": mode}
            for u in units
        ],
        "rateHz": rate,
        "frame": frame,
        "data": data,
    }


def reading(value, status="value", error=0.02):
    if value is None:
        return {"status": status, "value": None, "uncertainty": None}
    values = list(value) if isinstance(value, (tuple, list)) else [value]
    return {"status": status, "value": values, "uncertainty": [error] * len(values)}


def series(
    name,
    unit,
    values,
    *,
    spacing_us=100_000,
    times=None,
    domain="abstract",
    mode="instant",
):
    records = []
    for i, value in enumerate(values):
        at = i * spacing_us if times is None else times[i]
        sample = (
            value
            if isinstance(value, dict)
            else reading(value, "missing" if value is None else "value")
        )
        records.append({"atUs": at, "arrivedUs": at + 50, **sample})
    return source(
        "series",
        name,
        unit,
        records,
        rate=1_000_000 / spacing_us if times is None else None,
        domain=domain,
        mode=mode,
    )


def feature_series(dataset, channel=0):
    from art_mapping import Feature

    return tuple(
        Feature(
            i,
            record.at_us,
            record.sample.status,
            None if record.sample.value is None else record.sample.value[channel],
            None
            if record.sample.uncertainty is None
            else record.sample.uncertainty[channel],
        )
        for i, record in enumerate(dataset.payload)
    )
