"""Resolve sibling modules from this checkout for the standalone Python fixture lane."""

from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[2]
MODULES = (
    "native/contracts/art-inputs",
    "native/python/bioart",
    "packages/art-mapping",
    "research/biosignal-art",
    "research/atmospheric-art",
    "research/earth-space-art",
    "bench/movement-studies",
    "research/abstract-data-art",
    "research/signal-views",
    "bench/split-locality",
)


def connect():
    sys.path[0:0] = [str(ROOT / module) for module in MODULES]
