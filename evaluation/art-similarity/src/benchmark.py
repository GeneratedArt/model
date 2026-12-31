"""Fixed original similarity probes. Reports aggregate errors without private references."""

from collections import defaultdict
import json
import math
from pathlib import Path
import statistics
import sys
import time

sys.path.insert(
    0, str(Path(__file__).resolve().parents[3] / "research/creative-corpus/src")
)
from programs import geometry, raster
from similarity import describe, compare


def transformations(image):
    yield "exact", image
    yield "rotation", tuple(tuple(row) for row in zip(*reversed(image)))
    yield "palette", tuple(tuple(35 + value // 2 for value in row) for row in image)
    yield "central-crop", tuple(row[6:-6] for row in image[6:-6])


def _wilson(hits, total):
    proportion = hits / total
    z = 1.96
    shrink = 1 + z * z / total
    centre = (proportion + z * z / (2 * total)) / shrink
    span = (
        z
        * math.sqrt((proportion * (1 - proportion) + z * z / (4 * total)) / total)
        / shrink
    )
    return max(0, centre - span), min(1, centre + span)


def evaluate():
    groups = defaultdict(list)
    timing = []
    families = ("branching", "field-flow", "checker", "radial", "distance", "harmonics")
    for number, family in enumerate(families):
        source = raster(geometry(family, 200 + number * 13))
        before = describe(source, None)
        pairs = [(kind, image, True) for kind, image in transformations(source)]
        # Separately generated seeds in the same family are contrastive, never legal conclusions.
        pairs += [
            (
                "same-technique-new-seed",
                raster(geometry(family, 400 + number * 17)),
                False,
            )
        ]
        pairs += [
            (
                "unrelated-family",
                raster(geometry(families[(number + 2) % len(families)], 800 + number)),
                False,
            )
        ]
        for kind, other, expected in pairs:
            started = time.perf_counter()
            match = compare(before, describe(other, None), "output-review")
            timing.append(time.perf_counter() - started)
            groups[kind].append((bool(match), expected))
    families = {}
    for family, outcomes in sorted(groups.items()):
        matched = sum(match for match, _ in outcomes)
        expected = outcomes[0][1]
        families[family] = {
            "metric": "recall" if expected else "false-positive-rate",
            "matches": matched,
            "pairs": len(outcomes),
            "wilson95": _wilson(matched, len(outcomes)),
        }
    return {
        "evidenceClass": "synthetic",
        "holdout": "authored-public-comparison",
        "qualification": "review-only",
        "learnedDescriptor": "unavailable",
        "families": families,
        "comparisonMedianMs": statistics.median(timing) * 1000,
        "comparisonP95Ms": sorted(timing)[math.ceil(len(timing) * 0.95) - 1] * 1000,
    }


if __name__ == "__main__":
    print(json.dumps(evaluate(), indent=2))
