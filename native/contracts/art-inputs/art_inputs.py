"""Version 1 local input envelope. Data and metadata are never executable."""

from __future__ import annotations

import csv
import io
import json
import math
import re
import struct
from dataclasses import dataclass
from typing import Literal

MAX_BYTES = 1_048_576
MAX_ROWS = 16_384
MAX_TIME = 10**13
STATES = frozenset(
    {"value", "missing", "pause", "censored", "estimated", "invalid", "stale"}
)
NUMERIC = frozenset({"value", "estimated", "stale"})
KINDS = frozenset(
    {
        "series",
        "events",
        "categories",
        "matrix",
        "raster",
        "volume",
        "path",
        "points",
        "graph",
        "text-features",
        "sequence",
    }
)
SOURCE_CLASSES = frozenset(
    {
        "abstract",
        "motion",
        "biological",
        "atmospheric",
        "environmental",
        "oceanographic",
        "geological",
        "astronomical",
        "spatial",
    }
)
FRAME_AXES = {"right-handed": 3, "left-handed": 3, "screen-y-down": 2}
# factor and offset to the declared canonical unit
UNITS = {
    "1": ("unitless", 1.0, 0.0),
    "percent": ("ratio", 0.01, 0.0),
    "ratio": ("ratio", 1.0, 0.0),
    "mm": ("length", 0.001, 0.0),
    "cm": ("length", 0.01, 0.0),
    "m": ("length", 1.0, 0.0),
    "in": ("length", 0.0254, 0.0),
    "km": ("length", 1000.0, 0.0),
    "m/s": ("speed", 1.0, 0.0),
    "km/h": ("speed", 1 / 3.6, 0.0),
    "m/s2": ("acceleration", 1.0, 0.0),
    "rad/s": ("angular-speed", 1.0, 0.0),
    "s": ("duration", 1.0, 0.0),
    "ms": ("duration", 0.001, 0.0),
    "Hz": ("frequency", 1.0, 0.0),
    "deg": ("direction", 1.0, 0.0),
    "K": ("temperature", 1.0, 0.0),
    "C": ("temperature", 1.0, 273.15),
    "Pa": ("pressure", 1.0, 0.0),
    "hPa": ("pressure", 100.0, 0.0),
    "lx": ("illuminance", 1.0, 0.0),
    "dB": ("level", 1.0, 0.0),
    "ppm": ("concentration", 1.0, 0.0),
    "ug/m3": ("mass-concentration", 1.0, 0.0),
    "PSU": ("salinity", 1.0, 0.0),
    "NTU": ("turbidity", 1.0, 0.0),
    "uS": ("conductance", 1.0, 0.0),
    "uV2": ("band-power", 1.0, 0.0),
}


class InputError(ValueError):
    """Stable rule code suitable for a local receipt."""


def closed(value, keys: str) -> dict:
    if type(value) is not dict or set(value) != set(keys.split()):
        raise InputError("invalid_fields")
    return value


def token(value) -> str:
    if type(value) is not str or re.fullmatch(r"[a-z][a-z0-9-]{0,47}", value) is None:
        raise InputError("invalid_token")
    return value


def choice(value, options, code):
    if type(value) is not str or value not in options:
        raise InputError(code)
    return value


def number(value, limit=1e12) -> float:
    if type(value) not in (int, float) or not -limit <= value <= limit:
        raise InputError("invalid_number")
    return float(value) + 0.0


def integer(value, low=0, high=MAX_TIME) -> int:
    if type(value) is not int or not low <= value <= high:
        raise InputError("invalid_integer")
    return value


def bounded(value, cap=MAX_ROWS, empty=False) -> list:
    if type(value) is not list or not int(not empty) <= len(value) <= cap:
        raise InputError("list_bounds")
    return value


def unique(values, code="duplicate_identity"):
    if len(set(values)) != len(values):
        raise InputError(code)
    return tuple(values)


@dataclass(frozen=True)
class Channel:
    unit: str
    dimension: str
    calibration: str
    method: str
    mode: str

    @property
    def normalized_unit(self) -> str:
        return next(
            name for name, spec in UNITS.items() if spec == (self.dimension, 1.0, 0.0)
        )


@dataclass(frozen=True)
class Source:
    id: str
    source_class: str
    rights: str
    measure: str
    adapter: str
    estimated_error_us: int


@dataclass(frozen=True)
class Sample:
    status: str
    value: tuple[float, ...] | None
    uncertainty: tuple[float, ...] | None


@dataclass(frozen=True)
class Observation:
    at_us: int
    arrived_us: int
    sample: Sample


@dataclass(frozen=True)
class Dataset:
    kind: str
    source: Source
    channels: tuple[Channel, ...]
    rate_hz: float | None
    frame: str | None
    payload: tuple
    evidence_class: Literal["synthetic"] = "synthetic"
    presentation: str | None = None


def _sample(status, value, uncertainty, channels):
    status = choice(status, STATES, "invalid_sample_state")
    if status not in NUMERIC:
        if value is not None or uncertainty is not None:
            raise InputError("nonvalue_has_measurement")
        return Sample(status, None, None)
    if len(bounded(value, 16)) != len(channels) or len(bounded(uncertainty, 16)) != len(
        channels
    ):
        raise InputError("measurement_arity")
    outputs, errors = [], []
    for v, u, channel in zip(value, uncertainty, channels):
        factor, offset = UNITS[channel.unit][1:]
        error = number(u)
        if error < 0:
            raise InputError("negative_uncertainty")
        outputs.append(number(number(v) * factor + offset))
        errors.append(number(error * abs(factor)))
    return Sample(status, tuple(outputs), tuple(errors))


def _observations(data, channels, rate, allow_ties):
    rows = []
    for item in bounded(data):
        row = closed(item, "atUs arrivedUs status value uncertainty")
        at = integer(row["atUs"])
        arrived = integer(row["arrivedUs"])
        if rows and (at < rows[-1].at_us or (at == rows[-1].at_us and not allow_ties)):
            raise InputError("time_order")
        if rate is not None and rows:
            expected = (len(rows) * 1_000_000) / rate
            if abs(at - rows[0].at_us - expected) > 1:
                raise InputError("declared_rate_mismatch")
        rows.append(
            Observation(
                at,
                arrived,
                _sample(row["status"], row["value"], row["uncertainty"], channels),
            )
        )
    return tuple(rows)


def _paths(data, channels, frame):
    dimensions = FRAME_AXES[frame]
    rows = []
    for item in bounded(data):
        row = closed(item, "id position status value uncertainty")
        if len(bounded(row["position"], 3)) != dimensions:
            raise InputError("axis_arity")
        rows.append(
            (
                token(row["id"]),
                tuple(number(x) for x in row["position"]),
                _sample(row["status"], row["value"], row["uncertainty"], channels),
            )
        )
    unique([row[0] for row in rows])
    return tuple(rows)


def _field(kind, data, channels):
    field = closed(data, "shape cells axisUnits")
    shape = tuple(integer(n, 1, MAX_ROWS) for n in bounded(field["shape"], 3))
    if len(shape) != (3 if kind == "volume" else 2) or math.prod(shape) > MAX_ROWS:
        raise InputError("shape_bounds")
    axes = tuple(
        choice(unit, UNITS, "unknown_unit") for unit in bounded(field["axisUnits"], 3)
    )
    if len(axes) != len(shape):
        raise InputError("axis_arity")
    if len(bounded(field["cells"])) != math.prod(shape):
        raise InputError("shape_count_mismatch")
    cells = []
    for value in field["cells"]:
        cell = closed(value, "status value uncertainty")
        cells.append(
            _sample(cell["status"], cell["value"], cell["uncertainty"], channels)
        )
    return shape, axes, tuple(cells)


def _graph(data):
    graph = closed(data, "nodes edges")
    nodes = unique([token(node) for node in bounded(graph["nodes"])])
    members = set(nodes)
    edges = []
    for item in bounded(graph["edges"], empty=True):
        edge = closed(item, "id from to weight")
        a, b = token(edge["from"]), token(edge["to"])
        if a not in members or b not in members:
            raise InputError("unknown_graph_node")
        edges.append((token(edge["id"]), a, b, number(edge["weight"])))
    unique([e[0] for e in edges])
    return tuple(sorted(nodes)), tuple(sorted(edges))


def decode(value) -> Dataset:
    value = closed(value, "version kind source channels rateHz frame data")
    if type(value["version"]) is not int or value["version"] != 1:
        raise InputError("unsupported_version")
    kind = choice(value["kind"], KINDS, "unsupported_kind")
    source = closed(
        value["source"], "id class rights measure adapter clockErrorUs sensitivity"
    )
    if source["sensitivity"] != "synthetic":
        raise InputError("source_not_synthetic")
    origin = Source(
        token(source["id"]),
        choice(source["class"], SOURCE_CLASSES, "source_class"),
        choice(source["rights"], {"preview-only", "fixture-export"}, "source_rights"),
        token(source["measure"]),
        token(source["adapter"]),
        integer(source["clockErrorUs"], 0, 60_000_000),
    )
    channels = []
    for item in bounded(value["channels"], 16):
        row = closed(item, "unit calibration method mode")
        unit = choice(row["unit"], UNITS, "unknown_unit")
        channels.append(
            Channel(
                unit,
                UNITS[unit][0],
                token(row["calibration"]),
                token(row["method"]),
                choice(
                    row["mode"],
                    {"instant", "interval", "average", "accumulated"},
                    "channel_mode",
                ),
            )
        )
    channels = tuple(channels)
    rate = value["rateHz"]
    if rate is not None:
        rate = number(rate, 192_000)
        if rate <= 0 or kind != "series":
            raise InputError("rate_not_applicable")
    frame = value["frame"]
    if kind in {"path", "points", "raster", "volume"}:
        frame = choice(frame, FRAME_AXES, "frame_required")
    elif frame is not None:
        raise InputError("frame_not_applicable")
    data = value["data"]
    if kind in {"series", "events"}:
        payload = _observations(data, channels, rate, allow_ties=kind == "events")
    elif kind in {"matrix", "raster", "volume"}:
        payload = _field(kind, data, channels)
        if frame is not None and FRAME_AXES[frame] != len(payload[0]):
            raise InputError("axis_arity")
    elif kind in {"path", "points"}:
        payload = _paths(data, channels, frame)
    elif kind == "graph":
        payload = _graph(data)
    elif kind == "categories":
        payload = tuple(token(item) for item in bounded(data))
    else:
        entries = [closed(item, "status value uncertainty") for item in bounded(data)]
        payload = tuple(
            _sample(x["status"], x["value"], x["uncertainty"], channels)
            for x in entries
        )
    return Dataset(kind, origin, channels, rate, frame, payload)


def strict_json(raw: bytes | str):
    def pairs(items):
        unique([k for k, _ in items], "duplicate_key")
        return dict(items)

    def rejected(_):
        raise InputError("invalid_number")

    try:
        return json.loads(raw, object_pairs_hook=pairs, parse_constant=rejected)
    except InputError:
        raise
    except (ValueError, RecursionError, UnicodeError):
        raise InputError("malformed_json") from None


def _text(raw, cap):
    if type(raw) is not bytes or not 1 <= len(raw) <= cap:
        raise InputError("input_byte_limit")
    try:
        return raw.decode("utf-8")
    except UnicodeError:
        raise InputError("invalid_encoding") from None


def read_jsonl(raw: bytes) -> Dataset:
    lines = _text(raw, MAX_BYTES).splitlines()
    if not 2 <= len(lines) <= MAX_ROWS + 1:
        raise InputError("row_limit")
    header = strict_json(lines[0])
    if type(header) is not dict or "data" in header:
        raise InputError("invalid_header")
    return decode({**header, "data": [strict_json(row) for row in lines[1:]]})


def read_csv(raw: bytes, metadata: dict) -> Dataset:
    text = _text(raw, MAX_BYTES)
    if type(metadata) is not dict or "data" in metadata:
        raise InputError("invalid_header")
    if (
        metadata.get("kind") not in {"series", "events"}
        or len(bounded(metadata.get("channels"), 16)) != 1
    ):
        raise InputError("unsupported_csv_shape")
    expected = ["atUs", "arrivedUs", "status", "value", "uncertainty", "unit"]
    reader = csv.reader(io.StringIO(text, newline=""), strict=True)
    records = []
    try:
        if next(reader, None) != expected:
            raise InputError("csv_columns")
        unit = closed(metadata["channels"][0], "unit calibration method mode")["unit"]
        for at, arrived, status, value, uncertainty, declared in reader:
            if len(records) >= MAX_ROWS:
                raise InputError("row_limit")
            if declared != unit:
                raise InputError("mixed_units")
            if not all(re.fullmatch(r"[0-9]{1,14}", s) for s in (at, arrived)):
                raise InputError("invalid_timestamp")
            records.append(
                {
                    "atUs": int(at),
                    "arrivedUs": int(arrived),
                    "status": status,
                    "value": [float(value)] if value else None,
                    "uncertainty": [float(uncertainty)] if uncertainty else None,
                }
            )
    except InputError:
        raise
    except (csv.Error, ValueError):
        raise InputError("invalid_csv_record") from None
    return decode({**metadata, "data": records})


def read_binary(raw: bytes, metadata: dict) -> Dataset:
    # ASV1, little-endian count, then uint64 time and IEEE754 value/uncertainty.
    header, row = struct.Struct("<4sI"), struct.Struct("<Qdd")
    if type(raw) is not bytes or not header.size <= len(raw) <= MAX_BYTES:
        raise InputError("input_byte_limit")
    magic, count = header.unpack_from(raw)
    if (
        magic != b"ASV1"
        or not 1 <= count <= MAX_ROWS
        or len(raw) != header.size + count * row.size
    ):
        raise InputError("binary_layout")
    if (
        type(metadata) is not dict
        or "data" in metadata
        or metadata.get("kind") != "series"
    ):
        raise InputError("unsupported_binary_shape")
    return decode(
        {
            **metadata,
            "data": [
                {
                    "atUs": at,
                    "arrivedUs": at,
                    "status": "value",
                    "value": [v],
                    "uncertainty": [u],
                }
                for at, v, u in row.iter_unpack(memoryview(raw)[header.size :])
            ],
        }
    )
