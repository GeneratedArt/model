"""Independent influence masks and raster comparisons for single-split recipe edits."""

from hashlib import sha256
import json
from math import floor

from art_inputs import InputError, number
from fixture_inputs import reading, series


def activity(count, changed=None, rate=1.5, gap=4):
    if count not in {12, 21}:
        raise InputError("unsupported_split_count")
    speeds = [3 + i * 0.06 for i in range(count)]
    speeds[1] = 0
    speeds[gap] = reading(None, "missing")
    if changed is not None:
        speeds[changed] = rate
    return series("synthetic-splits", "m/s", speeds, domain="motion", mode="interval")


def encode(recipe):
    return json.dumps(
        recipe, sort_keys=True, separators=(",", ":"), allow_nan=False
    ).encode()


def digest(recipe):
    return sha256(encode(recipe)).hexdigest()


def render(recipe, width, height, mirror=False, fault=None):
    if (width, height) not in {(256, 96), (384, 144)}:
        raise InputError("unsupported_raster")
    controls = recipe["controls"]
    if len(controls) not in {12, 21} or len(controls) != len(recipe["states"]):
        raise InputError("invalid_split_recipe")
    foreground = (118, 203, 163)
    if fault == "palette":
        foreground = (211, 176, 120)
    if fault == "global-seed":
        foreground = tuple(32 + v % 192 for v in bytes.fromhex(digest(recipe)[:6]))
    image = bytearray(width * height * 3)
    count = len(controls)
    vmax = (
        max((v for v in controls if v is not None), default=0.0)
        if fault == "autoscale"
        else 1.0
    )
    vmax = vmax or 1.0
    seed = int(digest(recipe)[:4], 16) if fault == "global-seed" else 1447
    if fault == "blank":
        return bytes(image)
    for i, value in enumerate(controls):
        if fault == "frozen":
            value = 0.2 if value is not None else None
        if value is None and fault == "fabricate-zero":
            value = 0
        lo, hi = i * width // count, (i + 1) * width // count
        center = (lo + hi) // 2
        if fault == "shift-labels":
            center += 3
        top = (
            height * 2 // 5
            if value is None
            else height * 3 // 4
            - floor(number(value) * height / (2 * vmax))
            + ((seed + i * 313) % 3)
        )
        for y in range(top, height * 7 // 8):
            if value is None and y % 5 >= 2:
                continue
            for x0 in range(center - 2, center + 3):
                x = width - 1 - x0 if mirror else x0
                offset = 3 * (y * width + x)
                image[offset : offset + 3] = bytes(foreground)
    return bytes(image)


def compare(before, after, count, changed, width, height, mirror=False):
    if (
        len(before) != len(after)
        or len(before) != 3 * width * height
        or not 0 <= changed < count
    ):
        raise InputError("invalid_comparison")
    inside = outside = coverage = 0
    # The independent mask is a whole declared strip, with no neighbors or implicit resizing.
    for y in range(height):
        for x in range(width):
            at = 3 * (y * width + x)
            a, b = before[at : at + 3], after[at : at + 3]
            coverage += b != b"\0\0\0"
            if a != b:
                position = width - 1 - x if mirror else x
                if (
                    changed * width // count
                    <= position
                    < (changed + 1) * width // count
                ):
                    inside += 1
                else:
                    outside += 1
    return {
        "inside": inside,
        "outside": outside,
        "foreground": coverage,
        "pass": inside > 0 and outside == 0 and coverage > 0,
    }
