"""Measure the changed split in independently decoded RGB frames."""

import argparse
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "apps/art-inputs"))
from bootstrap import connect

connect()

from art_inputs import InputError, decode
from bioart import split_features
from split_locality import activity, compare, digest, render


def ppm_bytes(pixels, width, height):
    if len(pixels) != 3 * width * height:
        raise InputError("invalid_comparison")
    return f"P6\n{width} {height}\n255\n".encode("ascii") + pixels


def read_ppm(path, width, height):
    """Use only the canonical three-line header and bounded packed RGB."""
    header = f"P6\n{width} {height}\n255\n".encode("ascii")
    size = 3 * width * height
    with path.open("rb") as stream:
        if stream.read(len(header)) != header:
            raise InputError("ppm_header")
        pixels = stream.read(size + 1)
    if len(pixels) != size:
        raise InputError("ppm_payload")
    return pixels


def measurement(count, index, width, height, mirror, frames=None):
    if index == 4 or not 0 <= index < count:
        raise InputError("editable_split_required")
    baseline = split_features(decode(activity(count)), count)
    revised = split_features(decode(activity(count, index, 8.5)), count)
    size = (width, height)
    if size not in {(256, 96), (384, 144)}:
        raise InputError("unsupported_raster")
    if frames is None:
        before = render(baseline, *size, mirror)
        after = render(revised, *size, mirror)
    else:
        before, after = (read_ppm(path, *size) for path in frames)
    observed = compare(before, after, count, index, *size, mirror)
    # The source values are deliberately omitted from the receipt.
    return {
        "version": 1,
        "evidenceClass": "synthetic",
        "comparison": "external-rgb-edit" if frames else "python-reference-edit",
        "frameSize": size,
        "transform": "mirror-x" if mirror else "identity",
        "splitCount": count,
        "editedIndex": index,
        "baselineDigest": digest(baseline),
        "revisedDigest": digest(revised),
        "retainedRest": revised["states"][1] == "rest",
        "gapPreserved": baseline["states"][4] == revised["states"][4] == "missing",
        "productQualification": "unmeasured",
        **observed,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--count", type=int, choices=[12, 21], default=12)
    parser.add_argument("--index", type=int, default=6)
    parser.add_argument("--width", type=int, default=384)
    parser.add_argument("--height", type=int, default=144)
    parser.add_argument("--mirror", action="store_true")
    parser.add_argument("--frames", type=Path, nargs=2, metavar=("BEFORE", "AFTER"))
    args = parser.parse_args()
    try:
        receipt = measurement(args.count, args.index, args.width, args.height, args.mirror, args.frames)
    except InputError as error:
        parser.exit(2, f"{error}\n")
    except OSError:
        parser.exit(2, "frame_read_refused\n")
    print(json.dumps(receipt, sort_keys=True))
    return 0 if receipt["pass"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
