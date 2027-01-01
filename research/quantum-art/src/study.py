"""Render three explicitly labelled modes of the original Interference Loom study."""

import argparse
import cmath
import hashlib
import json
import math
from pathlib import Path
import platform
import resource
import subprocess
import sys
import time

from walk import Walk, classical, decorative, evolve, measure, observation


def render(folder, plan, shots, seed):
    started = time.perf_counter()
    wave = tuple(evolve(plan))
    probabilities = tuple(tuple(observation(a) for a in state) for state in wave)
    matched = tuple(classical(plan))
    points = 2 * plan.radius + 1
    cell = min(9, max(3, 378 // points))
    panel = points * cell
    height = (plan.steps + 1) * cell + 36
    width = 3 * panel + 56
    labels = ("Coherent walk", "Classical walk", "Decorative wave")
    svg = [
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" viewBox="0 0 {width} {height}">',
        "<title>Interference Loom</title>",
        '<rect width="100%" height="100%" fill="#101426"/>',
    ]
    for mode, title in enumerate(labels):
        start = 10 + mode * (panel + 18)
        svg.append(
            f'<g transform="translate({start} 28)"><text y="-9" fill="#e1e9e9" font-size="12">{title}</text>'
        )
        for tick, (coherent, classical_row) in enumerate(
            zip(probabilities, matched, strict=True)
        ):
            for position, ((probability, phase), ordinary) in enumerate(
                zip(coherent, classical_row, strict=True)
            ):
                level = (
                    probability,
                    ordinary,
                    decorative(tick, position - plan.radius, plan.radius),
                )[mode]
                if level < 1e-7:
                    continue
                hue = (
                    178 if phase is None else round((204 + 90 * phase / math.pi) % 360)
                )
                color = (f"hsl({hue},72%,69%)", "#f7b466", "#e596ca")[mode]
                svg.append(
                    f'<rect x="{position * cell}" y="{tick * cell}" width="{cell}" height="{cell}" '
                    f'fill="{color}" opacity="{level**0.36:.5f}"/>'
                )
        svg.append("</g>")
    svg.append("</svg>")
    image = ("\n".join(svg) + "\n").encode()
    report = {
        "version": 1,
        "evidenceClass": "synthetic",
        "engine": "python-cpu-f64",
        "modes": {
            "coherent": "simulation-of-discrete-unitary-walk",
            "classical": "matched-transition-probabilities",
            "decorative": "artistic-brightness",
        },
        "boundary": "causal-support-no-wrap",
        "grid": {"radius": plan.radius, "positions": points},
        "controls": {
            "steps": plan.steps,
            "coinAngle": plan.coin_angle,
            "coinPhase": plan.coin_phase,
            "initialAmplitudes": [
                (amplitude.real, amplitude.imag) for amplitude in plan.initial
            ],
            "shots": shots,
            "seed": seed,
        },
        "observable": "total-position-probability-and-masked-local-relative-phase",
        "maxMassError": max(
            abs(math.fsum(p for p, _ in row) - 1) for row in probabilities
        ),
        "finalTotalVariation": math.fsum(
            abs(p - q) for (p, _), q in zip(probabilities[-1], matched[-1], strict=True)
        )
        / 2,
        "final": {"coherent": probabilities[-1], "classical": matched[-1]},
        "measurement": measure(wave[-1], shots, seed),
        "svgDigest": "sha256:" + hashlib.sha256(image).hexdigest(),
        "elapsedSeconds": time.perf_counter() - started,
        "peakRssBytes": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        * (1 if sys.platform == "darwin" else 1024),
        "platform": platform.platform(),
    }
    source = subprocess.run(
        ["git", "rev-parse", "HEAD"],
        cwd=Path(__file__).parent,
        capture_output=True,
        text=True,
    )
    report["revision"] = source.stdout.strip() if source.returncode == 0 else None
    folder.mkdir()
    (folder / "interference-loom.svg").write_bytes(image)
    (folder / "walk.json").write_text(
        json.dumps(report, indent=2, allow_nan=False) + "\n", encoding="utf-8"
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--steps", type=int, default=56)
    parser.add_argument("--coin-angle", type=float, default=math.pi / 4)
    parser.add_argument("--coin-phase", type=float, default=0)
    parser.add_argument("--initial-phase", type=float, default=0.6)
    parser.add_argument("--initial-mix", type=float, default=0.33)
    parser.add_argument("--shots", type=int, default=4096)
    parser.add_argument("--seed", type=int, default=3361)
    args = parser.parse_args()
    if not 0 <= args.initial_mix <= 1 or not abs(args.initial_phase) <= math.tau:
        parser.error("initial mix or phase outside the study bounds")
    initial = (
        complex(math.sqrt(1 - args.initial_mix)),
        cmath.rect(math.sqrt(args.initial_mix), args.initial_phase),
    )
    render(
        args.output,
        Walk(args.steps, max(1, args.steps), args.coin_angle, args.coin_phase, initial),
        args.shots,
        args.seed,
    )
