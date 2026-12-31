"""Map only the built-in synthetic wave through the existing #234 mapping graph."""

import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(ROOT / "packages/art-mapping"), str(ROOT / "native/contracts/art-inputs")]
from art_mapping import Feature, parse_graph, present

SYNTHETIC_WAVE = [1, 3, 5, 3, 1, 2, 4, 2]


def main():
    if json.loads(sys.stdin.read(100)) != SYNTHETIC_WAVE:
        raise ValueError("unexpected_sensor_fixture")
    graph = {"version": 1, "controls": [{
        "id": "phase-seed", "target": "motion", "unit": "ratio", "rationale": "wave-phase",
        "association": "expressive", "steps": [{"op": "normalize", "settings": [0, 5]}],
        "limit": [0, 1], "seed": 0, "locked": None, "gap": "static",
    }]}
    features = tuple(Feature(i, i * 100_000, "synthetic", value) for i, value in enumerate(SYNTHETIC_WAVE))
    legend, results = present(parse_graph(graph), features)
    print(json.dumps({"graph": graph, "legend": legend, "phase": [
        {"value": point.value, "sample": point.influence} for point in results["phase-seed"]
    ]}, sort_keys=True))


if __name__ == "__main__":
    main()
