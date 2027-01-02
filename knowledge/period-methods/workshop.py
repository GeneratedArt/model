"""Original, editable exercises linked to narrow public citations."""

from argparse import ArgumentParser
import hashlib
import json
from math import cos, pi, sin
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "art-history" / "src"))
from art_history import Graph, Refusal, integer
from dossier import CASES
from verify_history import local_reader


EXERCISES = {
    "roman-temple": "ratio",
    "optical-spacing": "optical",
    "twelfth-century-material": "grid",
    "kinetic-work-and-replica": "wave",
    "computer-ink-method": "marks",
    "digital-identity-layout": "blocks",
    "audiovisual-automation": "cues",
}


def _tile(technique, control):
    count = control * 4
    shapes = []
    metrics = {}
    if technique == "ratio":
        width = 48 + control * 24
        x = (360 - width) / 2
        shapes.append(f'<rect x="{x:g}" y="67" width="{width}" height="84" fill="#78e0d1"/>')
        for col in range(3):
            start = x + (col + 1) * width / 4
            shapes.append(f'<path d="M{start:g} 67v84" stroke="#162734" stroke-width="2"/>')
        metrics = {"span": width, "height": 84}
    elif technique == "optical":
        for i in range(23):
            x = 25 + i * 14
            width = 1 if i % 2 == 0 else control
            shapes.append(f'<path d="M{x} 49v117" stroke="#f8efd8" stroke-width="{width}"/>')
        metrics = {"lineCount": 23, "frame": 0, "alternatingLineWidth": control}
    elif technique == "marks":
        for i in range(count):
            x = 25 + i * 8.4
            height = 10 + 3.5 * (i % 7)
            y = 110 - 43 * cos(i * 0.195)
            shapes.append(f'<path d="M{x:.2f} {y:.2f}v{height:.2f}" stroke="#78e0d1" stroke-width="2"/>')
        metrics = {"separateMarks": count}
    elif technique == "wave":
        for i in range(32):
            x = 31 + 9.4 * i
            y = 109 - 71 * sin(i * 0.13) * sin(control * pi / 8)
            shapes.append(f'<circle cx="{x:.2f}" cy="{y:.2f}" r="4" fill="#acc8ec"/>')
        metrics = {"movingNodes": 32, "phaseIndex": control}
    elif technique == "grid":
        for i in range(count):
            x = 37 + i * 8.4
            shapes.append(f'<path d="M{x:.2f} 39v126" stroke="#90dbc2" stroke-width="2"/>')
        for j in range(6):
            y = 52 + j * 20
            shapes.append(f'<path d="M25 {y}h322" stroke="#e4b388" stroke-width="2"/>')
        metrics = {"neutralIntersections": count * 6}
    elif technique == "blocks":
        shapes.append('<path d="M31 46h96M31 60h56" stroke="#f6ce9f" stroke-width="7"/>')
        for i in range(control):
            x, y = 32 + 43 * i, 134 - (i % 3) * 11
            shapes.append(f'<rect x="{x}" y="{y}" width="28" height="22" fill="#96d5d9"/>')
        metrics = {"layoutBlocks": control, "titleBandWidth": 96}
    elif technique == "cues":
        vertices = []
        for i in range(count):
            x = 25 + 8.9 * i
            y = 120 - 31 * sin(i * 0.39)
            vertices.append(f"{x:.2f},{y:.2f}")
            shapes.append(f'<circle cx="{x:.2f}" cy="{y:.2f}" r="3" fill="#f3bf97"/>')
        shapes.insert(0, f'<polyline points="{" ".join(vertices)}" stroke="#83d8c6" fill="none"/>')
        metrics = {"orderedCuePoints": count}
    return "".join(shapes), metrics


def worked_case(graph, name, baseline=3, change=7, read=None):
    baseline, change = integer(baseline, 1, 8), integer(change, 1, 8)
    if baseline == change or name not in EXERCISES:
        raise Refusal("workshop_profile")
    case = next(item for item in CASES if item.id == name)
    state = graph.state(case.claim)
    if (
        state not in {"source-checked", "approved"}
        or case.comparison_source in graph.withdrawals()
        or graph.sources[case.comparison_source].permission == "restricted"
    ):
        raise Refusal("workshop_source_unavailable")
    verification = None if read is None else graph.verify_sources(case.claim, read)
    if verification is not None and verification["status"] != "verified-bytes":
        raise Refusal("workshop_source_verification_failed")
    before, original = _tile(EXERCISES[name], baseline)
    after, revised = _tile(EXERCISES[name], change)
    receipt = {
        "version": 1,
        "role": "contemporary-interpretation",
        "case": name,
        "historicalReconstruction": False,
        "assetPermission": "none",
        "references": graph.citations(graph.claims[case.claim]),
        "sourceState": state,
        "sourceVerification": None if verification is None else verification["status"],
        "claimDigest": graph.digest(case.claim),
        "before": {"control": baseline, "measurements": original},
        "after": {"control": change, "measurements": revised},
        "counterexample": case.counterexample,
    }
    # Shared viewport, line style and background. Source context never changes the geometry.
    svg = ('<svg xmlns="http://www.w3.org/2000/svg" width="720" height="210" viewBox="0 0 720 210">'
           '<rect width="720" height="210" fill="#162734"/>'
           '<path d="M360 16v178" stroke="#3b5565" stroke-dasharray="2 5"/>'
           f'<g id="before">{before}</g><g id="after" transform="translate(360 0)">{after}</g></svg>\n')
    receipt["svgDigest"] = "sha256:" + hashlib.sha256(svg.encode()).hexdigest()
    return svg, receipt


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("case", choices=EXERCISES.keys())
    parser.add_argument("output", type=Path)
    parser.add_argument("--baseline", type=int, default=3)
    parser.add_argument("--change", type=int, default=7)
    parser.add_argument("--evidence-dir", type=Path)
    parser.add_argument("--withdraw-source", action="append", default=[])
    args = parser.parse_args()
    try:
        g = Graph.load(withdrawals=args.withdraw_source)
        reader = None if args.evidence_dir is None else local_reader(args.evidence_dir)
        svg, receipt = worked_case(g, args.case, args.baseline, args.change, reader)
        args.output.mkdir(mode=0o700, exist_ok=False)
        (args.output / "comparison.svg").write_text(svg, encoding="utf-8")
        (args.output / "study.json").write_text(json.dumps(receipt, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    except Refusal as error:
        parser.exit(2, f"{error}\n")
    except OSError:
        parser.exit(2, "workshop_io_refused\n")


if __name__ == "__main__":
    main()
