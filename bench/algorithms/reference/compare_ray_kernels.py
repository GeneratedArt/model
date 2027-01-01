"""Measure full-frame agreement for the optional Rust orthographic CPU kernel."""

from dataclasses import replace
from pathlib import Path
import argparse
import statistics
import struct
import subprocess
import time

from render_art_studies import write_json
from fractal_space import Slice, ray_preview


def python_indices(spec, size, span, start, length, samples):
    indices = []
    for row in range(size):
        y = (row + 0.5 - size / 2) * span / size
        for col in range(size):
            x = (col + 0.5 - size / 2) * span / size
            depth = ray_preview(spec, (x, y, start), (0, 0, 1), length, samples)[
                "distance"
            ]
            indices.append(
                65535 if depth is None else round(depth * (samples - 1) / length)
            )
    return indices


def compare(binary):
    observations = []
    size, span, start, length, samples = 72, 2.3, -1.35, 2.7, 33
    for offset in (-0.28, 0, 0.28):
        spec = replace(Slice(constant=(-0.55, 0.2, 0.1, 0), cap=36), offset=offset)
        args = [
            size,
            span,
            start,
            length,
            samples,
            spec.cap,
            spec.bailout,
            spec.offset,
            *spec.constant,
        ]
        t0 = time.perf_counter()
        expected = python_indices(spec, size, span, start, length, samples)
        python_time = time.perf_counter() - t0
        times = []
        for _ in range(5):
            t0 = time.perf_counter()
            result = subprocess.run(
                [binary, *map(str, args)], check=True, capture_output=True, timeout=5
            )
            times.append(time.perf_counter() - t0)
            actual = [value for (value,) in struct.iter_unpack("<H", result.stdout)]
            if len(actual) != len(expected):
                raise ValueError("native_ray_extent")
            mismatches = sum(a != b for a, b in zip(actual, expected, strict=True))
            if mismatches:
                raise ValueError(
                    f"{mismatches} mismatching native ray indices at offset {offset}"
                )
        observations.append(
            {
                "offset": offset,
                "pixels": len(expected),
                "mismatches": 0,
                "pythonSeconds": python_time,
                "rustMedianProcessSeconds": statistics.median(times),
            }
        )
    bad_shape = subprocess.run(
        [binary, *map(str, (256, span, start, length, 256, 512, 2, 0, 0, 0, 0, 0))],
        capture_output=True,
        timeout=5,
    )
    if (
        bad_shape.returncode == 0
        or bad_shape.stdout
        or b"ray work budget" not in bad_shape.stderr
    ):
        raise ValueError("native_ray_budget_guard_failed")
    return {
        "size": size,
        "samples": samples,
        "observations": observations,
        "rejectsOversizedWorkload": True,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("receipt", type=Path)
    args = parser.parse_args()
    write_json(args.receipt, compare(args.binary.resolve()))
