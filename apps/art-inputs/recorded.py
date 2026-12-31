"""Small offline readers for fixture OSC bundles and static SensorThings observations."""

from datetime import datetime, timezone
import re
import struct

from art_inputs import (
    MAX_BYTES,
    MAX_ROWS,
    InputError,
    bounded,
    closed,
    decode,
    strict_json,
)

OSC_MESSAGE = b"/fixture/sample\0,ff\0"
UTC = timezone.utc


def read_osc(raw, metadata):
    """Fixed fixture recording format with length-prefixed standard OSC bundles."""
    if type(raw) is not bytes or not 1 <= len(raw) <= MAX_BYTES or raw[:4] != b"OSC1":
        raise InputError("osc_recording_format")
    if (
        type(metadata) is not dict
        or metadata.get("kind") != "events"
        or "data" in metadata
    ):
        raise InputError("osc_metadata")
    pos, first, records = 4, None, []
    header_size = 8 + 8 + 4
    expected = header_size + len(OSC_MESSAGE) + 8
    while pos < len(raw):
        if len(records) >= MAX_ROWS:
            raise InputError("row_limit")
        if len(raw) - pos < 4 + expected:
            raise InputError("osc_truncated")
        size = struct.unpack_from(">I", raw, pos)[0]
        if size != expected:
            raise InputError("osc_unsupported_bundle")
        pos += 4
        if raw[pos : pos + 8] != b"#bundle\0":
            raise InputError("osc_unsupported_bundle")
        timetag, item = struct.unpack_from(">QI", raw, pos + 8)
        start = pos + header_size
        if (
            timetag in {0, 1}
            or item != len(OSC_MESSAGE) + 8
            or raw[start : start + len(OSC_MESSAGE)] != OSC_MESSAGE
        ):
            raise InputError("osc_unsupported_message")
        if first is None:
            first = timetag
        if timetag < first:
            raise InputError("time_order")
        at = (timetag - first) * 1_000_000 // (2**32)
        value, uncertainty = struct.unpack_from(">ff", raw, start + len(OSC_MESSAGE))
        records.append(
            {
                "atUs": at,
                "arrivedUs": at,
                "status": "value",
                "value": [value],
                "uncertainty": [uncertainty],
            }
        )
        pos += size
    return decode({**metadata, "data": records})


def _moment(value):
    if (
        type(value) is not str
        or len(value) > 40
        or re.fullmatch(
            r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)", value
        )
        is None
    ):
        raise InputError("timestamp_offset_required")
    try:
        return datetime.fromisoformat(value).astimezone(UTC)
    except (ValueError, OverflowError):
        raise InputError("invalid_timestamp") from None


def _elapsed(a, b):
    delta = a - b
    return (delta.days * 86400 + delta.seconds) * 1_000_000 + delta.microseconds


def read_observations(raw, metadata):
    if type(raw) is not bytes or not 1 <= len(raw) <= MAX_BYTES:
        raise InputError("input_byte_limit")
    if (
        type(metadata) is not dict
        or metadata.get("kind") not in {"events", "series"}
        or "data" in metadata
    ):
        raise InputError("observation_metadata")
    export = closed(strict_json(raw), "value")
    epoch, records = None, []
    for item in bounded(export["value"]):
        row = closed(item, "phenomenonTime resultTime result uncertainty status")
        moment, arrival = _moment(row["phenomenonTime"]), _moment(row["resultTime"])
        if epoch is None:
            epoch = min(moment, arrival)
        records.append(
            {
                "atUs": _elapsed(moment, epoch),
                "arrivedUs": _elapsed(arrival, epoch),
                "status": row["status"],
                "value": None if row["result"] is None else [row["result"]],
                "uncertainty": None
                if row["uncertainty"] is None
                else [row["uncertainty"]],
            }
        )
    return decode({**metadata, "data": records})
