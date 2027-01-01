"""Export an editable fixed synthetic geometry comparison, without model inference."""

import argparse
import hashlib
import json
from pathlib import Path
import resource
import subprocess
import sys
import time

from controls import EDIT, evaluate_controls, spatial_edit
from fields import analytic, fourier, periodic_fixture


def study(directory):
    start = time.perf_counter()
    methods = (
        ("Analytic", analytic),
        ("Fourier", fourier),
        ("Fixed periodic", periodic_fixture),
    )
    side = 40
    patch = 3
    svg = [
        '<svg xmlns="http://www.w3.org/2000/svg" width="413" height="292" viewBox="0 0 413 292">',
        '<title>Continuity Plate</title><rect width="100%" height="100%" fill="#111724"/>',
    ]
    for col, (name, method) in enumerate(methods):
        sample = spatial_edit(method)
        ox = 10 + col * 136
        svg.append(f'<text x="{ox}" y="20" font-size="12" fill="#e1e9e9">{name}</text>')
        for row, (time_value, offset) in enumerate(((0.375, 0), (0.625, EDIT))):
            oy = 29 + row * 130
            for y in range(side):
                for x in range(side):
                    point = (
                        1.7 * x / (side - 1) - 0.85,
                        1.7 * y / (side - 1) - 0.85,
                        0.17,
                    )
                    brightness = sample(point, time_value, (0, 0, 1), offset)
                    shade = (
                        round(32 + 215 * brightness),
                        round(48 + 140 * brightness),
                        round(90 + 85 * brightness),
                    )
                    fill = "#" + bytes(shade).hex()
                    svg.append(
                        f'<rect x="{ox + patch * x}" y="{oy + patch * y}" width="{patch}" height="{patch}" fill="{fill}"/>'
                    )
    svg.append("</svg>")
    output = ("\n".join(svg) + "\n").encode()
    report = evaluate_controls()
    revision = subprocess.run(
        ["git", "rev-parse", "HEAD"],
        cwd=Path(__file__).parent,
        capture_output=True,
        text=True,
    )
    stats = {
        "version": 1,
        "revision": revision.stdout.strip() if revision.returncode == 0 else None,
        "evidenceClass": "synthetic",
        "mode": "authored-geometry-fixtures",
        "columns": [name for name, _ in methods],
        "z": 0.17,
        "rows": [
            {"time": 0.375, "translationX": 0},
            {"time": 0.625, "translationX": EDIT},
        ],
        "report": report,
        "svgDigest": "sha256:" + hashlib.sha256(output).hexdigest(),
        "elapsedSeconds": time.perf_counter() - start,
        "peakRssBytes": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        * (1 if sys.platform == "darwin" else 1024),
    }
    directory.mkdir()
    (directory / "continuity-plate.svg").write_bytes(output)
    (directory / "comparison.json").write_text(
        json.dumps(stats, indent=2, allow_nan=False) + "\n", encoding="utf-8"
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    study(parser.parse_args().output)
