"""Bounded offline similarity signals for human review, version 1."""

import ast
from dataclasses import dataclass
import hashlib
import itertools
import json
import math
import re
from typing import Callable

Image = tuple[tuple[int, ...], ...]
METHOD = "synthetic-structure-pixels/1"
TOKEN = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}")
DIGEST = re.compile(r"[a-f0-9]{64}")


class Refusal(ValueError):
    """Stable reason for an unsupported or invalid descriptor."""


def code_fingerprint(source: str) -> str:
    """Python-only structural comparison. A fingerprint carries no source text."""
    if type(source) is not str or len(source.encode()) > 32_000:
        raise Refusal("code_bounds")
    try:
        tree = ast.parse(source)
    except (SyntaxError, RecursionError, ValueError):
        raise Refusal("code_unavailable") from None
    names: dict[str, int] = {}
    count = 0

    def name(value: str) -> str:
        # Keep interpreter and data-model names whose spellings carry meaning.
        if value in {
            "print",
            "range",
            "len",
            "round",
            "zip",
            "enumerate",
            "int",
            "float",
            "str",
            "json",
            "__name__",
        }:
            return value
        return f"binding_{names.setdefault(value, len(names))}"

    for node in ast.walk(tree):
        count += 1
        if count > 6_000:
            raise Refusal("code_bounds")
        if isinstance(node, ast.Name):
            node.id = name(node.id)
        elif isinstance(node, ast.arg):
            node.arg = name(node.arg)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            node.name = name(node.name)
    try:
        structure = ast.dump(tree, include_attributes=False)
    except RecursionError:
        raise Refusal("code_bounds") from None
    return hashlib.sha256(structure.encode()).hexdigest()


def validate_pixels(pixels: Image) -> Image:
    if type(pixels) is not tuple or not 8 <= len(pixels) <= 256:
        raise Refusal("pixel_bounds")
    width = len(pixels[0])
    if not 8 <= width <= 256 or any(
        type(row) is not tuple or len(row) != width for row in pixels
    ):
        raise Refusal("pixel_bounds")
    if any(
        type(value) is not int or not 0 <= value <= 255
        for row in pixels
        for value in row
    ):
        raise Refusal("pixel_range")
    return pixels


def image_digest(pixels: Image) -> str:
    """Canonical decoded pixels, independent of image encoding."""
    image = validate_pixels(pixels)
    header = f"{len(image)}x{len(image[0])}\n".encode()
    return hashlib.sha256(
        header + bytes(itertools.chain.from_iterable(image))
    ).hexdigest()


def _bins(pixels: Image, columns=16, rows=16) -> tuple[float, ...]:
    height, width = len(pixels), len(pixels[0])
    values = []
    for y in range(rows):
        top = y * height // rows
        bottom = max(top + 1, (y + 1) * height // rows)
        for x in range(columns):
            left = x * width // columns
            right = max(left + 1, (x + 1) * width // columns)
            values.append(
                sum(sum(line[left:right]) for line in pixels[top:bottom])
                / ((bottom - top) * (right - left))
            )
    return tuple(values)


def _rotate(image: Image) -> Image:
    return tuple(tuple(column) for column in zip(*reversed(image)))


def _normalize(values: tuple[float, ...]) -> tuple[float, ...]:
    mean = sum(values) / len(values)
    variance = sum((value - mean) ** 2 for value in values) / len(values)
    if variance <= 1:
        return ()
    scale = math.sqrt(variance)
    return tuple(min(3.0, max(-3.0, (value - mean) / scale)) for value in values)


def _descriptor(image: Image) -> tuple[tuple[float, ...], int]:
    grid = _bins(image)
    bits = 0
    for row in range(16):
        for col in range(15):
            offset = 16 * row + col
            bits = (bits << 1) | int(grid[offset] > grid[offset + 1] + 1)
    return _normalize(grid), bits


def _windows(image: Image):
    yield image
    h, w = len(image), len(image[0])
    y, x = h // 8, w // 8
    if h - 2 * y >= 8 and w - 2 * x >= 8:
        yield tuple(row[x : w - x] for row in image[y : h - y])


def descriptors(image: Image):
    current = validate_pixels(image)
    results = []
    for _ in range(4):
        results.extend(_descriptor(window) for window in _windows(current))
        current = _rotate(current)
    return tuple(results)


def distance(left, right) -> float | None:
    result = math.inf
    for (a, pa), (b, pb) in itertools.product(left, right):
        if not a or not b:
            continue
        shape_error = sum(abs(x - y) for x, y in zip(a, b)) / (len(a) * 6)
        gradient_error = (pa ^ pb).bit_count() / 240
        result = min(result, 0.8 * shape_error + 0.2 * gradient_error)
    return None if math.isinf(result) else result


def geometry_fingerprint(geometry) -> str:
    if type(geometry) not in (tuple, list) or not 1 <= len(geometry) <= 512:
        raise Refusal("geometry_bounds")
    canonical = []
    for shape in geometry:
        if (
            not isinstance(shape, (list, tuple))
            or len(shape) != 5
            or shape[0] not in {"line", "circle", "rect"}
        ):
            raise Refusal("geometry_shape")
        if any(
            type(value) not in (int, float)
            or not math.isfinite(value)
            or abs(value) > 1024
            for value in shape[1:]
        ):
            raise Refusal("geometry_range")
        coords = tuple(round(value, 3) for value in shape[1:])
        if shape[0] == "line" and coords[:2] > coords[2:]:
            coords = coords[2:] + coords[:2]
        canonical.append((shape[0], *coords))
    return hashlib.sha256(
        json.dumps(sorted(canonical), separators=(",", ":")).encode()
    ).hexdigest()


@dataclass(frozen=True)
class Descriptor:
    image: str
    visual: tuple
    code: str | None
    geometry: str | None


def describe(pixels: Image, code: str | None, geometry=None) -> Descriptor:
    return Descriptor(
        image_digest(pixels),
        descriptors(pixels),
        code_fingerprint(code) if code is not None else None,
        geometry_fingerprint(geometry) if geometry is not None else None,
    )


# Frozen on editable synthetic reference families. Public development and held-out examples are separate.
THRESHOLDS = {"dataset-exclusion": 0.074, "output-review": 0.101}


def compare(a: Descriptor, b: Descriptor, purpose: str) -> tuple[str, ...]:
    if purpose not in THRESHOLDS:
        raise Refusal("unknown_comparison_purpose")
    reasons = []
    if a.image == b.image:
        reasons.append("exact-decoded-pixels")
    if a.code is not None and a.code == b.code:
        reasons.append("same-python-structure")
    if a.geometry is not None and a.geometry == b.geometry:
        reasons.append("same-geometry")
    visual = distance(a.visual, b.visual)
    if visual is not None and visual <= THRESHOLDS[purpose]:
        reasons.append("near-perceptual")
    return tuple(reasons)


@dataclass(frozen=True)
class Reference:
    id: str
    revision: str
    load: Callable[[], Descriptor]


def _valid_descriptor(value):
    if not isinstance(value, Descriptor) or not isinstance(value.image, str) or not DIGEST.fullmatch(value.image):
        return False
    if any(item is not None and (not isinstance(item, str) or not DIGEST.fullmatch(item))
           for item in (value.code, value.geometry)):
        return False
    if type(value.visual) is not tuple or len(value.visual) not in (0, 4, 8):
        return False
    return all(
        type(row) is tuple and len(row) == 2
        and type(row[0]) is tuple and len(row[0]) in (0, 256)
        and all(type(cell) in (float, int) and math.isfinite(cell) and abs(cell) <= 3 for cell in row[0])
        and type(row[1]) is int and 0 <= row[1] < (1 << 240)
        for row in value.visual
    )


def screen(subject: Descriptor, refs, authorize, current_epoch, purpose: str):
    """Private candidates stay behind the authorization port, including their descriptor loaders."""
    if purpose not in THRESHOLDS:
        raise Refusal("unknown_comparison_purpose")
    refs = tuple(refs)
    if len(refs) > 2_000:
        raise Refusal("comparison_limit")
    epoch = current_epoch()
    inconclusive = {"method": METHOD, "status": "inconclusive", "matches": []}
    if type(epoch) is not int or epoch < 0 or not _valid_descriptor(subject):
        return inconclusive
    allowed = []
    seen = set()
    for ref in refs:
        if current_epoch() != epoch:
            return inconclusive
        if not isinstance(ref, Reference) or not all(
            isinstance(part, str) and TOKEN.fullmatch(part) for part in (ref.id, ref.revision)
        ):
            raise Refusal("invalid_similarity_reference")
        if authorize(ref.id, ref.revision, purpose) is not True:
            continue
        identity = (ref.id, ref.revision)
        if identity in seen:
            raise Refusal("duplicate_similarity_reference")
        seen.add(identity)
        # Stop before loading another descriptor if the pinned private candidate set is stale.
        if current_epoch() != epoch:
            return {"method": METHOD, "status": "inconclusive", "matches": []}
        try:
            descriptor = ref.load()
        except (ValueError, TypeError, OSError, RecursionError):
            return inconclusive
        if current_epoch() != epoch or authorize(ref.id, ref.revision, purpose) is not True:
            return inconclusive
        if not _valid_descriptor(descriptor):
            return inconclusive
        reasons = compare(subject, descriptor, purpose)
        if reasons:
            allowed.append((ref, reasons))
    # A new withdrawal can arrive while a descriptor is loaded. Drop the whole stale receipt.
    if current_epoch() != epoch or any(
        authorize(ref.id, ref.revision, purpose) is not True for ref, _ in allowed
    ) or current_epoch() != epoch:
        return inconclusive
    return {
        "method": METHOD,
        "status": "review-required" if allowed else "inconclusive",
        "matches": [
            {"reference": ref.id, "revision": ref.revision, "reasons": reason}
            for ref, reason in allowed
        ],
    }
