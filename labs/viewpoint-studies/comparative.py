"""Replay shared original inputs through editable form, layout, craft and movement studies."""

import argparse
from dataclasses import asdict
from hashlib import sha256
import json
from pathlib import Path

import studio
from art_history import Graph, Refusal as HistoryRefusal
from craft_studies import artwork, star, verify, weave
from editable import (
    ablations,
    compare_edit,
    geometry_digest,
    observed,
    operator_contract,
)
from form_grammar import (
    DEFAULT_PALETTE,
    OPERATORS,
    PROFILES,
    Refusal,
    bounded,
    diagram,
    original,
    svg,
)
from instruction_score import Replay, STUDIES, TRACE as GESTURE, parse_score
from layout_series import COMPARISONS, SERIES, parse_layout, studies
from synchronized import TRACE, comparison, parse_view

RECIPE = {
    "version": 1,
    "sample": 3,
    "formEdits": {"negative-space": 50},
    "view": {
        "horizon": 152,
        "aperture": 226,
        "pace": 100,
        "reverse": False,
        "views": 3,
        "plane": "front",
        "depthOrder": "far-first",
    },
    "layout": {
        "grid": None,
        "margin": None,
        "titleScale": 36,
        "baselineShift": 0,
        "thicknessMm": 2.4,
        "font": "system-sans",
    },
    "craft": {
        "warp": 8,
        "weft": 6,
        "size": 192,
        "starPoints": 7,
        "baseSpacing": 0.02,
        "spacingGain": 0.035,
        "colorRhythm": True,
    },
    "motion": {
        "density": 6,
        "frameCount": 24,
        "ticksPerFrame": 4,
        "playheadHz": 120,
        "amplitude": 12,
        "trailLength": 3,
        "viewport": 460,
        "instruction": "sweep",
    },
}


def json_text(value):
    return json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n"


def _unique_keys(items):
    result = dict(items)
    if len(result) != len(items):
        raise Refusal("duplicate_recipe_field")
    return result


def read_recipe(path):
    with path.open("rb") as file:
        data = file.read(32769)
    if len(data) > 32768:
        raise Refusal("recipe_budget")
    return json.loads(data, object_pairs_hook=_unique_keys)


def _forms(edits, artifacts):
    if type(edits) is not dict or set(edits) - set(OPERATORS):
        raise Refusal("form_edits")
    evidence = {}
    for profile in PROFILES:
        initial = original(profile)
        current = initial
        changes = []
        for field in sorted(edits):
            current, receipt = compare_edit(current, field, edits[field])
            changes.append(receipt)
        geometry = diagram(current)
        artifacts[f"form-{profile}.svg"] = svg(
            geometry, f"Original form study — {profile}"
        )
        evidence[profile] = {
            "initialControls": dict(initial.controls),
            "controls": dict(current.controls),
            "baselineDigest": geometry_digest(diagram(initial)),
            "editedDigest": geometry_digest(geometry),
            "observations": observed(geometry),
            "changes": changes,
            "ablations": ablations(profile),
        }
    return evidence


def _craft(config, sample, artifacts):
    if type(config) is not dict or set(config) != set(RECIPE["craft"]):
        raise Refusal("craft_fields")
    baseline = bounded(config["baseSpacing"], -0.1, 0.1, "craft_spacing")
    gain = bounded(config["spacingGain"], -0.04, 0.04, "craft_spacing")
    if type(config["colorRhythm"]) is not bool:
        raise Refusal("color_phase")
    phase = sample // 2 if config["colorRhythm"] else None
    spacing = baseline + (SERIES[sample] - 5) * gain
    assembly = weave(
        config["warp"],
        config["weft"],
        config["size"],
        spacing=spacing,
        clear_crossings=True,
        color_phase=phase,
    )
    artifacts["crossing-assembly.svg"] = artwork(assembly)
    artifacts["neutral-star.svg"] = svg(
        star(config["starPoints"]),
        "Neutral compass construction",
        width=192,
        height=192,
    )
    return {
        **verify(assembly),
        "spacing": spacing,
        "eventDensity": SERIES[sample],
        "colorPhase": phase,
        "contextualMotifs": "ineligible",
        "contextReview": ["ceremonial", "uncertain", "disputed"],
    }


def _motion(score, artifacts):
    evidence = {}
    for mode in STUDIES:
        state = Replay(mode, score, reduced=False).play()
        start = state.artwork()
        frames = []
        for _ in range(score.frame_count):
            frames.append(
                {
                    **state.receipt(),
                    "sceneDigest": geometry_digest(state.world()),
                    "screenDigest": geometry_digest(state.screen()),
                }
            )
            state = state.advance()
        artifacts[f"still-life-{mode}.svg"] = start
        artifacts[f"still-life-{mode}-sample.svg"] = state.seek(
            score.frame_count // 4
        ).artwork()
        evidence[mode] = frames
    artifacts["still-life-reduced.svg"] = Replay("optical", score).artwork()
    return evidence


def produce(output, recipe, *, context=True, withdrawals=()):
    if (
        type(recipe) is not dict
        or set(recipe) != set(RECIPE)
        or type(recipe["version"]) is not int
        or recipe["version"] != 1
    ):
        raise Refusal("recipe_version")
    sample = recipe["sample"]
    if type(sample) is not int or not 0 <= sample < len(SERIES):
        raise Refusal("series_sample")
    view, layout, score = (
        parse_view(recipe["view"]),
        parse_layout(recipe["layout"]),
        parse_score(recipe["motion"]),
    )
    refs = studio.reference_trace(Graph.load(withdrawals=withdrawals), context)
    artifacts = {}
    form_evidence = _forms(recipe["formEdits"], artifacts)

    viewpoints = {}
    for scene in ("courtyard", "held-out"):
        for mono in (False, True):
            name = scene + ("-monochrome" if mono else "")
            art, viewpoints[name] = comparison(
                scene=scene, tick=sample, config=view, monochrome=mono
            )
            artifacts[f"view-{name}.svg"] = art

    materials = []
    for i, color in enumerate(DEFAULT_PALETTE):
        channels = tuple(int(color[j : j + 2], 16) / 255 for j in (1, 3, 5))
        materials.append(
            f"newmtl slot-{i}\nKd {channels[0]:.6f} {channels[1]:.6f} {channels[2]:.6f}\n"
        )
    artifacts["shared-palette.mtl"] = "\n".join(materials)

    layouts = {}
    for profile in COMPARISONS:
        outputs, layouts[profile] = studies(profile, sample, layout)
        for medium, content in outputs.items():
            suffix = "obj" if medium == "object" else "svg"
            artifacts[f"{medium}-{profile}.{suffix}"] = content
    craft = _craft(recipe["craft"], sample, artifacts)
    motion = _motion(score, artifacts)
    artifacts["recipe.json"] = json_text(recipe)
    artifacts["motion-timeline.json"] = json_text(
        {"version": 1, "gestureTrace": GESTURE, "studies": motion}
    )
    proof = {
        "version": 1,
        "fixtureVersion": 1,
        "evidenceClass": "synthetic",
        "sourceInputs": {
            "series": SERIES,
            "viewTrace": TRACE,
            "sample": sample,
            "subject": "Courtyard and Still Life",
            "assetPermission": "none",
        },
        "operatorContract": operator_contract(),
        "forms": form_evidence,
        "views": viewpoints,
        "layouts": layouts,
        "craft": craft,
        "context": refs,
        "sha256": {
            name: sha256(value.encode()).hexdigest()
            for name, value in artifacts.items()
        },
    }
    output.mkdir()
    for name, value in artifacts.items():
        (output / name).write_bytes(value.encode())
    (output / "comparative-evidence.json").write_bytes(json_text(proof).encode())
    return proof


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument(
        "--recipe", type=Path, help="An edited copy of the generated recipe.json"
    )
    parser.add_argument("--context-free", action="store_true")
    parser.add_argument("--withdraw-source", action="append", default=[])
    args = parser.parse_args()
    try:
        produce(
            args.output,
            read_recipe(args.recipe) if args.recipe else RECIPE,
            context=not args.context_free,
            withdrawals=args.withdraw_source,
        )
    except (Refusal, HistoryRefusal) as error:
        parser.exit(2, f"comparative_study_refused ({error})\n")
    except (OSError, ValueError, RecursionError):
        parser.exit(2, "comparative_recipe_or_output_unavailable\n")


if __name__ == "__main__":
    main()
