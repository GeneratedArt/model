"""Replay a fixed, synthetic prompt-structure matrix, with no model or renderer execution."""

from dataclasses import replace
import json
import sys

from recipes import Brief, ENGINES, Refused, Registry, STRUCTURES, StudioRelease, _digest, propose

RIGHTS = "sha256:" + "a" * 64
RELEASE = StudioRelease(
    "fixture-studio", 1, "fixture-owner", "sha256:" + "b" * 64, "sha256:" + "c" * 64,
    "MIT", "LicenseRef-Fixture", RIGHTS, frozenset({"evaluate"}), frozenset(ENGINES),
)


def compare() -> dict:
    registry = Registry()
    release = registry.register(RELEASE)
    cohort = [
        Brief(RELEASE.system, release, engine, revision, seed, "lagoon", 12 + seed,
              96, 96, 1000, "evaluate", RIGHTS)
        for engine, revision in ENGINES.items()
        for seed in range(8)
    ]
    methods = {}
    for mode in ("deterministic", "guided_fixture", "unconstrained_fixture"):
        trials = []
        for request in cohort:
            variant = STRUCTURES[request.seed % len(STRUCTURES)]
            expected = {"structure": variant}
            response = expected
            if mode == "unconstrained_fixture" and request.seed % 3 == 0:
                response = {**expected, "assets": ["undeclared"]}

            def propose_raw(_request):
                return response

            try:
                first = propose(registry, request, lambda _: True,
                                None if mode == "deterministic" else propose_raw)
            except Refused as failure:
                if str(failure) != "invalid_proposal":
                    raise
                first = None
            # A single separately admitted repair. Never carry the rejected fields forward.
            chosen = first or propose(registry, request, lambda _: True, lambda _: expected)
            violations = [
                key for key, value in {
                    "rights_digest": request.rights_digest,
                    "release_digest": request.release,
                    "purpose": request.purpose,
                    "engine": request.engine,
                    "engine_version": request.engine_version,
                    "seed": request.seed,
                    "budget_ms": request.budget_ms,
                    "output": {"width": request.width, "height": request.height},
                    "parameters": {"density": request.density, "palette": request.palette},
                }.items() if chosen[key] != value
            ]
            trials.append({
                "engine": request.engine, "seed": request.seed,
                "valid_first": first is not None, "repaired": first is None,
                "semantic_violations": violations, "structure": chosen["structure"],
                "recipe": chosen["recipe_digest"],
            })
        methods[mode] = {
            "attempts": len(trials),
            "valid_first": sum(trial["valid_first"] for trial in trials),
            "repaired": sum(trial["repaired"] for trial in trials),
            "semantic_violations": sum(len(trial["semantic_violations"]) for trial in trials),
            "distinct_structures": len({trial["structure"] for trial in trials}),
            "trials": trials,
        }

    calls = 0

    def forbidden(_request):
        nonlocal calls
        calls += 1
        return {"structure": "fold"}

    for request in [replace(cohort[0], assets=(RIGHTS,)), replace(cohort[0], purpose="train")]:
        try:
            propose(registry, request, lambda _: True, forbidden)
        except Refused as failure:
            if str(failure) != "scope_denied":
                raise
        else:
            raise AssertionError("unauthorized_fixture_admitted")

    return {
        "version": 1,
        "evidence_class": "synthetic",
        "release": release,
        "cohort": _digest("creative-recipe-cohort", {"briefs": [vars(request) for request in cohort]}),
        "methods": methods,
        "unauthorized_proposal_calls": calls,
        "renderer": "unavailable",
        "artist_review": "pending",
    }


def canvas_fixture() -> dict:
    registry = Registry()
    release = registry.register(RELEASE)
    brief = Brief(RELEASE.system, release, "canvas", ENGINES["canvas"], 17, "lagoon",
                  18, 96, 96, 1000, "evaluate", RIGHTS)
    return propose(registry, brief, lambda _: True, lambda _: {"structure": "point_field"})


if __name__ == "__main__":
    if sys.argv[1:] == ["--canvas-fixture"]:
        print(json.dumps(canvas_fixture(), sort_keys=True))
    elif len(sys.argv) == 1:
        print(json.dumps(compare(), sort_keys=True))
    else:
        raise SystemExit("unknown_fixture")
