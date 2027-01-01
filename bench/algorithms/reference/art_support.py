"""Shared bounded scientific study utilities. Uses only Python's standard library."""

import hashlib
import json
import math
import struct
import zlib


def integer(value, low, high, code):
    if type(value) is not int or not low <= value <= high:
        raise ValueError(code)
    return value


def bounded(value, low, high, code):
    if (
        type(value) not in (int, float)
        or not math.isfinite(value)
        or not low <= value <= high
    ):
        raise ValueError(code)
    return value


def digest(value):
    encoded = json.dumps(
        value, allow_nan=False, sort_keys=True, separators=(",", ":")
    ).encode()
    return "sha256:" + hashlib.sha256(encoded).hexdigest()


def png(width, height, rgb):
    integer(width, 1, 2048, "invalid_image_width")
    integer(height, 1, 2048, "invalid_image_height")
    stride = 3 * width
    if len(rgb) != stride * height or width * height > 2_000_000:
        raise ValueError("invalid_image_buffer")

    def chunk(name, body):
        return (
            struct.pack(">I", len(body))
            + name
            + body
            + struct.pack(">I", zlib.crc32(name + body))
        )

    scan = b"".join(
        b"\0" + rgb[offset : offset + stride] for offset in range(0, len(rgb), stride)
    )
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
        + chunk(b"sRGB", b"\0")
        + chunk(b"IDAT", zlib.compress(scan))
        + chunk(b"IEND", b"")
    )


def palette_raster(values, stops):
    """Colour application is downstream of every scientific field or histogram."""
    if len(stops) < 2 or any(
        len(rgb) != 3 or any(type(c) is not int or not 0 <= c <= 255 for c in rgb)
        for rgb in stops
    ):
        raise ValueError("invalid_study_palette")
    rgb = bytearray()
    for value in values:
        bounded(value, 0, 1, "invalid_palette_coordinate")
        position = value * (len(stops) - 1)
        low = min(math.floor(position), len(stops) - 2)
        fraction = position - low
        rgb.extend(
            round(a * (1 - fraction) + b * fraction)
            for a, b in zip(stops[low], stops[low + 1], strict=True)
        )
    return bytes(rgb)


def variation_report(seeds, sample):
    if len(seeds) < 32 or len(seeds) > 256 or len(set(seeds)) != len(seeds):
        raise ValueError("invalid_variation_cohort")
    counts = {}
    degenerate = 0
    for seed in seeds:
        integer(seed, 0, 0xFFFFFFFF, "invalid_variation_seed")
        identity, empty = sample(seed)
        counts[identity] = counts.get(identity, 0) + 1
        degenerate += bool(empty)
    collisions = sum(n * (n - 1) // 2 for n in counts.values())
    return {
        "seeds": len(seeds),
        "distinct": len(counts),
        "collisionPairs": collisions,
        "degenerate": degenerate,
        "passesVariation": len(counts) >= len(seeds) - 2 and not degenerate,
    }
