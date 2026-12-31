"""Generate original visual evidence with no historical image inputs."""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[2]
MODULES = (
    "knowledge/art-history/src",
    "knowledge/period-methods",
    "apps/technique-lab",
    "packages/form-grammar",
    "labs/viewpoint-studies",
    "labs/design-systems",
    "labs/craft-patterns",
    "labs/abstraction-motion",
)
sys.path[0:0] = [str(ROOT / name) for name in MODULES]

from art_history import Graph, Refusal as HistoryRefusal, read_json
from dossier import audit
import abstraction
import craft_studies
import design_studies
import form_grammar
import viewpoints
import techniques

REFERENCES = {
    "fixed-view": (
        "Linear projection and a controlled horizon",
        (
            "met-renaissance-lead",
            "vitruvius-temple-proportion",
            "svg-coordinates-contemporary",
        ),
    ),
    "viewing-window": (
        "Progressive modern aperture with unchanged object identities",
        ("met-scroll-lead",),
    ),
    "picture-planes": (
        "Three selected camera projections",
        ("picasso-papers-class-0", "moma-perspective-lead"),
    ),
    "repeat-construction": (
        "Modular original repeat",
        ("treillage-border-technique", "cooper-morris-lead"),
    ),
    "curved-structure": (
        "Original bent strokes and rhythmic spacing",
        ("england-printed-textile-technique", "vam-art-nouveau-lead"),
    ),
    "geometric-facets": (
        "Faceted layout around a fixed text hierarchy",
        ("deco-shop-interior-technique", "vam-deco-lead"),
    ),
    "workshop-grid": (
        "Contemporary geometry exercises in coloured modules",
        ("jacquard-pattern-drawing-technique", "archive-bauhaus-lead"),
    ),
    "spatial-division": (
        "Offset rectangular divisions rather than a historical poster",
        ("mondrian-composition-class-0", "de-stijl-exhibition-poster-date"),
    ),
    "editorial-grid": (
        "A present-day typographic grid with accessible reading order",
        ("willisau-jazz-poster-technique", "smith-swiss-lead"),
    ),
    "neutral-star": (
        "Independently constructed polygon with no transferred motif",
        ("early-islamic-square-technique", "met-geometry-lead"),
    ),
    "neutral-assembly": (
        "Alternating modern crossings and independently chosen strip counts",
        ("ghana-prestige-cloth-technique", "indonesia-sarong-technique"),
    ),
    "optical": (
        "Implied motion in stationary original geometry",
        ("riley-blaze-class-0", "moma-op-lead"),
    ),
    "kinetic": (
        "Actual displacement on a modern fixture clock",
        ("moma-kinetic-lead",),
    ),
    "score": (
        "Original bounded plotter marks",
        ("lewitt-wall-1970-credit", "vam-plotter-lead"),
    ),
    "contour": (
        "Landmark-preserving contour reduction",
        ("hepworth-sea-form-material",),
    ),
    "facets": ("Original plane overlap", ("picasso-papers-material",)),
    "gesture": ("A bounded authored trajectory", ("rothko-black-1959-class-0",)),
}


def reference_trace(graph, enabled=True):
    output = {}
    for profile, (operation, claim_ids) in REFERENCES.items():
        observations = []
        if enabled:
            for key in claim_ids:
                state = graph.state(key)
                if state != "withdrawn":
                    observations.append(
                        {
                            "claim": key,
                            "reviewState": state,
                            "role": "comparative-context",
                            "citations": graph.citations(graph.claims[key]),
                        }
                    )
        output[profile] = {
            "operation": operation,
            "role": "contemporary-interpretation",
            "references": observations,
            "historicalReconstruction": False,
            "assetPermission": "none",
        }
    return output


def score():
    data = json.loads(
        (ROOT / "apps/technique-lab/test/fixture_queries.json").read_text()
    )
    scores = {}
    for mode in ("lexical", "facets", "hybrid"):
        first = top = 0
        for expected, text in data:
            result = techniques.rank(
                text,
                "canvas",
                frozenset({"seed", "field", "rules", "points", "shape", "motion"}),
                500,
                admitted=frozenset(techniques.CARDS),
                mode=mode,
            )
            ids = [method["id"] for method in result["methods"]]
            first += bool(ids and ids[0] == expected)
            top += expected in ids
        scores[mode] = {"top1": first, "top3": top, "total": len(data)}
    return {"evidenceClass": "synthetic", "productionApproval": False, "scores": scores}


def produce(output, *, evidence=None, context=True):
    output.mkdir()
    evidence = Graph.load() if evidence is None else evidence
    findings = audit(evidence)
    hashes = {}

    def write(name, text):
        raw = text.encode()
        with (output / name).open("xb") as file:
            file.write(raw)
        hashes[name] = hashlib.sha256(raw).hexdigest()

    write("viewpoint-comparison.svg", viewpoints.plate())
    write("courtyard-source.svg", viewpoints.source_plan())
    for name in form_grammar.PROFILES:
        recipe = form_grammar.original(name)
        write(
            f"form-{name}.svg",
            form_grammar.svg(
                form_grammar.diagram(recipe), f"Contemporary form study — {name}"
            ),
        )
    for name in design_studies.PROFILES:
        write(f"poster-{name}.svg", design_studies.artwork(name, 6, "poster"))
        write(f"tile-{name}.svg", design_studies.artwork(name, 6, "tile"))
        write(f"object-{name}.obj", design_studies.folded_object(name, 6))
    weave = craft_studies.weave()
    write("crossing-assembly.svg", craft_studies.artwork(weave))
    write(
        "neutral-star.svg",
        form_grammar.svg(
            craft_studies.star(), "Neutral compass construction", width=192, height=192
        ),
    )
    for mode in abstraction.MODES:
        write(f"still-life-{mode}.svg", abstraction.artwork(mode))
    motion = {
        "version": 1,
        "evidenceClass": "synthetic",
        "interpretation": "actual-motion",
        "stepTicks": 24,
        "frames": [
            {
                "tick": t,
                "landmarks": [
                    {"id": p.id, "xy": p.coordinates[:2]}
                    for p in frame
                    if p.shape == "circle"
                ],
            }
            for t, frame in abstraction.replay("kinetic", 720, reduced=False)
        ],
    }
    write("still-life-motion.json", json.dumps(motion, indent=2) + "\n")
    proof = {
        "version": 1,
        "evidenceClass": "synthetic",
        "assets": "original vectors",
        "forms": [
            form_grammar.receipt(form_grammar.original(k))
            for k in form_grammar.PROFILES
        ],
        "comparisonCases": len(findings),
        "approvedHistoricalCases": sum(
            row["historicalGenerationEligible"] for row in findings
        ),
        "referenceTrace": reference_trace(evidence, context),
        "weave": craft_studies.verify(weave),
        "sha256": hashes,
        "optical": abstraction.assessment("optical", 6),
    }
    write("study-evidence.json", json.dumps(proof, indent=2, ensure_ascii=False) + "\n")
    return proof


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--research",
        help="Search the curated graph. Research returns explicit draft states.",
    )
    parser.add_argument("--language", default="en")
    parser.add_argument("--mode", choices=("research", "facts"), default="facts")
    parser.add_argument(
        "--output", type=Path, help="A new destination for original editable SVGs"
    )
    parser.add_argument("--evaluate", action="store_true")
    parser.add_argument(
        "--context-free",
        action="store_true",
        help="Detach comparative context from original geometry",
    )
    parser.add_argument(
        "--withdrawals", type=Path, help="Local JSON with withdrawn public source IDs"
    )
    parser.add_argument(
        "--withdraw-source",
        action="append",
        default=[],
        help="Withdraw a public source ID for this request. Repeat to withdraw more.",
    )
    args = parser.parse_args()
    try:
        revoked = read_json(args.withdrawals) if args.withdrawals else []
        if type(revoked) is not list or any(type(item) is not str for item in revoked):
            raise HistoryRefusal("withdrawal_record")
        revoked.extend(args.withdraw_source)
        if args.research:
            result = Graph.load(withdrawals=revoked).query(
                args.research, language=args.language, mode=args.mode, limit=8
            )
        elif args.output:
            result = produce(
                args.output,
                evidence=Graph.load(withdrawals=revoked),
                context=not args.context_free,
            )
        elif args.evaluate:
            result = score()
        else:
            parser.error("choose --research, --output or --evaluate")
        print(json.dumps(result, ensure_ascii=False, indent=2))
    except (OSError, HistoryRefusal, form_grammar.Refusal):
        parser.exit(2, "offline_study_refused\n")


if __name__ == "__main__":
    main()
