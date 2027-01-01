"""Local fixture adapters over the unchanged v1 artistic input envelope."""

from dataclasses import replace
from math import cos, radians

from art_inputs import (
    MAX_BYTES,
    UNITS,
    InputError,
    bounded,
    choice,
    closed,
    decode,
    integer,
    number,
    strict_json,
    token,
    unique,
    _text,
)
from fixture_inputs import source

LOCAL_EXTENT_M = 5_000
EARTH_RADIUS_M = 6_371_008.8


def read_table(raw: bytes):
    """Read a v1 numeric table with named columns and stable local row order."""
    doc = closed(strict_json(_text(raw, MAX_BYTES)), "version rights columns rows")
    integer(doc["version"], 1, 1)
    columns = [
        closed(value, "name unit") for value in bounded(doc["columns"], 16)
    ]
    names = unique([token(col["name"]) for col in columns])
    rows = [closed(value, "id status values uncertainties") for value in bounded(doc["rows"])]
    keys = " ".join(names)
    ids = unique([token(row["id"]) for row in rows])
    data = []
    for _, row in sorted(zip(ids, rows)):
        status = row["status"]
        values, uncertainties = row["values"], row["uncertainties"]
        if values is not None or uncertainties is not None:
            values = closed(values, keys)
            uncertainties = closed(uncertainties, keys)
            values, uncertainties = [values[name] for name in names], [uncertainties[name] for name in names]
        data.append({"status": status, "value": values, "uncertainty": uncertainties})
    envelope = source("sequence", "tabular-fixture", tuple(col["unit"] for col in columns), data)
    envelope["source"].update(rights=doc["rights"], adapter="art-table-v1")
    return replace(decode(envelope), presentation="stable-row-id")


def _lonlat(value):
    pair = bounded(value, 2)
    if len(pair) != 2:
        raise InputError("longitude_latitude_arity")
    lon, lat = number(pair[0], 180), number(pair[1], 90)
    return lon, lat


def read_geojson(raw: bytes):
    """Read Point features in a bounded lon/lat region and project them to local metres."""
    doc = closed(strict_json(_text(raw, MAX_BYTES)), "type features reference unit rights")
    if doc["type"] != "FeatureCollection":
        raise InputError("geojson_collection_required")
    lon0, lat0 = _lonlat(doc["reference"])
    if abs(lat0) > 80:
        raise InputError("geojson_polar_region")
    data = []
    for item in bounded(doc["features"], 4096):
        feature = closed(item, "type id geometry properties")
        geometry = closed(feature["geometry"], "type coordinates")
        if feature["type"] != "Feature" or geometry["type"] != "Point":
            raise InputError("geojson_point_required")
        lon, lat = _lonlat(geometry["coordinates"])
        east = EARTH_RADIUS_M * radians(lon - lon0) * cos(radians(lat0))
        north = EARTH_RADIUS_M * radians(lat - lat0)
        if max(abs(east), abs(north)) > LOCAL_EXTENT_M:
            raise InputError("geojson_local_extent")
        sample = closed(feature["properties"], "status value uncertainty")
        data.append({
            "id": token(feature["id"]),
            "position": [east, north, 0],
            "status": sample["status"],
            "value": None if sample["value"] is None else [number(sample["value"])],
            "uncertainty": None if sample["uncertainty"] is None else [number(sample["uncertainty"])],
        })
    unique([row["id"] for row in data])
    data.sort(key=lambda row: row["id"])
    envelope = source("points", "geospatial-fixture", choice(doc["unit"], UNITS, "unknown_unit"), data,
                      frame="right-handed", domain="spatial")
    envelope["source"].update(rights=doc["rights"], adapter="geojson-point-v1")
    return replace(decode(envelope), presentation="local-east-north-metres")
