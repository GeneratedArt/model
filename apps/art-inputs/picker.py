"""Local picker and deterministic preview. The CLI starts with built-in synthetic sources."""

from __future__ import annotations

import os
from pathlib import Path
import re
import stat

from art_inputs import (
    MAX_BYTES,
    Dataset,
    InputError,
    decode,
    read_binary,
    read_csv,
    read_jsonl,
)
from art_mapping import Feature, parse_graph, present
from bioart import Grant, Session, public_status
from fixture_inputs import feature_series
from earth_space_study import scan
import abstract_study
import atmospheric_study
import biosignal_study
import earth_space_study
import movement_study
from recorded import read_observations, read_osc

READERS = {
    "csv": read_csv,
    "jsonl": read_jsonl,
    "asv": read_binary,
    "osc": read_osc,
    "observations": read_observations,
}
CATALOGUE = {
    "fixture": "offline-replay",
    "csv": "local-import",
    "jsonl": "local-import",
    "asv": "local-import",
    "osc": "offline-replay",
    "observations": "local-import",
    "wearable": "unavailable",
    "midi-device": "unavailable",
    "weather-fetch": "unavailable",
    "buoy-fetch": "unavailable",
    "seismic-fetch": "unavailable",
    "earth-observation-fetch": "unavailable",
}
DOMAINS = {
    "abstract": abstract_study.fixtures,
    "atmospheric": atmospheric_study.fixtures,
    "biosignal": biosignal_study.fixtures,
    "earth": earth_space_study.fixtures,
    "motion": movement_study.fixtures,
}


def describe():
    return tuple(
        {"adapter": key, "status": state, "live": False}
        for key, state in CATALOGUE.items()
    )


def load_local(root: Path, filename: str, *, approved_synthetic: bool, metadata=None):
    if not approved_synthetic:
        raise InputError("source_permission_required")
    if (
        type(filename) is not str
        or re.fullmatch(
            r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,80}\.(csv|jsonl|asv|osc|observations)",
            filename,
        )
        is None
    ):
        raise InputError("unsupported_filename")
    adapter = filename.rsplit(".", 1)[1]
    if adapter == "jsonl" and metadata is not None:
        raise InputError("unexpected_metadata")
    directory = file = None
    try:
        directory = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        file = os.open(
            filename, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=directory
        )
        info = os.fstat(file)
        if not stat.S_ISREG(info.st_mode):
            raise InputError("not_regular_fixture")
        if not 0 < info.st_size <= MAX_BYTES:
            raise InputError("input_byte_limit")
        with os.fdopen(file, "rb") as stream:
            file = None
            raw = stream.read(MAX_BYTES + 1)
        if len(raw) != info.st_size or len(raw) > MAX_BYTES:
            raise InputError("file_size_changed")
    except OSError:
        raise InputError("local_read_refused") from None
    finally:
        if file is not None:
            os.close(file)
        if directory is not None:
            os.close(directory)
    if adapter == "jsonl":
        return read_jsonl(raw)
    return READERS[adapter](raw, metadata)


def built_in(domain, name):
    adapter = DOMAINS.get(domain)
    if adapter is None:
        raise InputError("unknown_fixture")
    items = adapter()
    if name not in items:
        raise InputError("unknown_fixture")
    return decode(items[name])


def features(dataset, channel):
    if type(channel) is not int or not 0 <= channel < len(dataset.channels):
        raise InputError("channel_binding")
    match dataset.kind:
        case "series" | "events":
            return feature_series(dataset, channel)
        case "raster":
            return scan(dataset, channel, frame="fixture-grid-v1", cell_pitch_m=1)
        case "matrix" | "volume":
            return sample_features(dataset.payload[2], channel)
        case "points" | "path":
            return sample_features(tuple(row[-1] for row in dataset.payload), channel)
        case "text-features" | "sequence":
            return sample_features(dataset.payload, channel)
        case "graph":
            nodes, edges = dataset.payload
            return tuple(
                Feature(i, i * 100_000, "value", edge[-1])
                for i, edge in enumerate(edges)
            )
        case _:
            raise InputError("categorical_numeric_mapping_requires_declaration")


def sample_features(samples, channel):
    return tuple(
        Feature(
            i,
            i * 100_000,
            sample.status,
            None if sample.value is None else sample.value[channel],
            None if sample.uncertainty is None else sample.uncertainty[channel],
        )
        for i, sample in enumerate(samples)
    )


class Picker:
    def __init__(self, account):
        self._session = Session(account)
        self._dataset: Dataset | None = None
        self._lineage = None
        self._playing = False

    def select(self, dataset, grant: Grant, artwork, now_us):
        lineage = self._session.admit(dataset, grant, artwork, now_us)
        if self._dataset is not None and self._dataset.source.id != dataset.source.id:
            self.forget()
        self._lineage, self._dataset = lineage, dataset
        self._playing = False

    def inspect(self, now_us):
        self._verify("preview", now_us)
        ds = self._dataset
        timed = ds.kind in {"series", "events"}
        order, interval = {
            "graph": ("stable-edge-id", 100_000),
            "raster": ("row-major-scan", 80_000),
            "matrix": ("row-major-cells", 100_000),
            "volume": ("row-major-cells", 100_000),
            "categories": ("unmapped-labels", None),
        }.get(
            ds.kind,
            ("observed-order", None) if timed else ("fixture-list-order", 100_000),
        )
        return {
            "evidenceClass": "synthetic",
            "kind": ds.kind,
            "clockErrorUs": ds.source.estimated_error_us if timed else None,
            "timeBasis": "observed-microseconds"
            if timed
            else "synthetic-presentation-microseconds",
            "presentationOrder": order,
            "presentationIntervalUs": interval,
            "retention": "memory-only",
            "channels": [
                {
                    "label": f"channel-{i + 1}",
                    "sourceUnit": c.unit,
                    "unit": c.normalized_unit,
                    "basis": c.dimension,
                    "calibration": "declared",
                    "mode": c.mode,
                }
                for i, c in enumerate(ds.channels)
            ],
        }

    def preview(self, channel, graph, now_us, *, muted=False, static=False, solo=None):
        self._verify("derive", now_us)
        return present(
            graph,
            features(self._dataset, channel),
            muted=muted,
            static=static,
            solo=solo,
        )

    def start_replay(self, now_us):
        self._verify("preview", now_us)
        self._playing = True
        return {"status": "offline-replay", "live": False}

    def stop(self):
        self._playing = False

    def forget(self):
        self.stop()
        if self._dataset is not None:
            self._session.revoke(self._dataset.source.id)
        self._dataset, self._lineage = None, None
        return public_status(False)

    def allow_export(self, purpose, now_us):
        if purpose not in {"save", "share"}:
            raise InputError("purpose_denied")
        self._verify(purpose, now_us)
        if self._dataset.source.rights != "fixture-export":
            raise InputError("source_rights")

    def _verify(self, purpose, now_us):
        if self._dataset is None:
            raise InputError("selection_required")
        self._session.verify(self._lineage, purpose, now_us)


def demo_graph(low=0, high=1):
    return parse_graph(
        {
            "version": 1,
            "controls": [
                {
                    "id": "mark-height",
                    "target": "geometry",
                    "unit": "normalized",
                    "rationale": "height-follows-feature",
                    "association": "expressive",
                    "steps": [{"op": "normalize", "settings": [low, high]}],
                    "limit": [0, 1],
                    "seed": 17,
                    "gap": "mask",
                    "locked": None,
                },
                {
                    "id": "fixed-hue",
                    "target": "colour",
                    "unit": "degrees",
                    "rationale": "artist-palette",
                    "association": "expressive",
                    "steps": [],
                    "limit": [0, 360],
                    "seed": 79,
                    "gap": "static",
                    "locked": 174,
                },
                {
                    "id": "resonance",
                    "target": "sound",
                    "unit": "hertz",
                    "rationale": "feature-controls-resonance",
                    "association": "expressive",
                    "steps": [
                        {"op": "normalize", "settings": [low, high]},
                        {"op": "calibrate", "settings": [260, 100]},
                    ],
                    "limit": [100, 360],
                    "seed": 31,
                    "gap": "silence",
                    "locked": None,
                },
            ],
        }
    )
