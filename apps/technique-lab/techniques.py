"""Offline evaluation of technique ranking on original synthetic briefs."""

from dataclasses import dataclass
import re
import unicodedata


class Refusal(ValueError):
    """Stable query refusal code."""


@dataclass(frozen=True)
class Method:
    id: str
    visual: str
    phrases: tuple[str, ...]
    targets: frozenset[str]
    inputs: frozenset[str]
    work: int
    assumptions: str
    failure: str
    fallback: str


FIXTURES = (
    Method(
        "flow",
        "Flow-field streamlines",
        (
            "follow direction",
            "bend along vectors",
            "curl lines",
            "curving currents",
            "swept trails",
        ),
        frozenset({"canvas", "svg"}),
        frozenset({"seed", "field"}),
        120,
        "Fixed step through a bounded vector field",
        "Long steps skip curvature",
        "Shorten the step or use static lines",
    ),
    Method(
        "warp",
        "Noise domain warping",
        (
            "deform coordinates",
            "bend sampling space",
            "fold a grid",
            "wavy lattice",
            "stretch the coordinate map",
        ),
        frozenset({"canvas", "svg"}),
        frozenset({"seed"}),
        160,
        "Bound the deformation relative to sample pitch",
        "Strong warps fold or alias",
        "Use a small analytic displacement",
    ),
    Method(
        "diffusion",
        "Reaction diffusion spots",
        (
            "growing spots",
            "chemical islands",
            "two concentration fields",
            "branching spot texture",
            "diffusing blobs",
        ),
        frozenset({"canvas"}),
        frozenset({"seed", "field"}),
        240,
        "Bound time and diffusion steps",
        "An unstable step creates nonfinite concentrations",
        "Use continuous fields without feedback",
    ),
    Method(
        "grammar",
        "L-system rewriting",
        (
            "branching plant",
            "rewrite symbols",
            "turtle branches",
            "bracketed stem",
            "recursive twigs",
        ),
        frozenset({"canvas", "svg"}),
        frozenset({"seed", "rules"}),
        230,
        "Bound expansions and require balanced stack",
        "Branch count explodes",
        "Reduce generations",
    ),
    Method(
        "fractal",
        "Self-similar fractal outlines",
        (
            "copy at smaller scales",
            "nested coastlines",
            "self similar edge",
            "recursive triangle",
            "same shape at several scales",
        ),
        frozenset({"canvas", "svg"}),
        frozenset({"seed"}),
        270,
        "Bound depth and total vertices",
        "Fine detail subpixels alias",
        "Decrease depth and use a cutoff",
    ),
    Method(
        "cells",
        "Voronoi nearest-site regions",
        (
            "nearest landmark",
            "partition by closest point",
            "territory around each seed",
            "closest sites",
            "irregular neighbouring cells",
        ),
        frozenset({"canvas", "svg"}),
        frozenset({"points"}),
        130,
        "Use finite distinct sites",
        "Equal-distance events require a tie rule",
        "Show independent points with influence circles",
    ),
    Method(
        "mesh",
        "Delaunay triangulation",
        (
            "triangular mesh",
            "join sites by triangles",
            "planar triangulation",
            "empty circumcircle",
            "triangular neighbour links",
        ),
        frozenset({"canvas", "svg"}),
        frozenset({"points"}),
        140,
        "Use bounded input sites and a robust orientation test",
        "Collinear or duplicate sites fail",
        "Use a polyline for collinear coordinates",
    ),
    Method(
        "distance",
        "Signed distance contour",
        (
            "distance from the boundary",
            "inside outside field",
            "radius of a rounded outline",
            "equal offset contours",
            "negative interior distance",
        ),
        frozenset({"canvas", "svg"}),
        frozenset({"seed", "shape"}),
        90,
        "Distance sign and units share a defined convention",
        "A negative interior gets flipped",
        "Compare with an analytic box",
    ),
    Method(
        "packing",
        "Non-overlapping Poisson disc samples",
        (
            "keep dots apart",
            "space points with a minimum gap",
            "avoid overlaps",
            "equal minimum spacing",
            "circles do not collide",
        ),
        frozenset({"canvas", "svg"}),
        frozenset({"seed"}),
        100,
        "Choose a radius and finite sampling budget",
        "A dense request fails to place enough samples",
        "Lower density or use a deterministic sparse grid",
    ),
    Method(
        "agents",
        "Flocking and particle systems",
        (
            "agents align their headings",
            "boids follow neighbors",
            "a moving swarm",
            "cohesion and separation",
            "particles steer together",
        ),
        frozenset({"canvas"}),
        frozenset({"seed", "motion"}),
        180,
        "Set fixed timestep and bounded neighborhood",
        "The flock drifts with display FPS",
        "Use an authored static trajectory",
    ),
)

CARDS = {m.id: m for m in FIXTURES}


def _terms(text):
    fold = "".join(
        c
        for c in unicodedata.normalize("NFKD", text.casefold())
        if not unicodedata.combining(c)
    )
    return frozenset(re.findall(r"[^\W_]+", fold))


def _neighbors(text):
    words = _terms(text)
    concepts = set()
    for method in FIXTURES:
        for cue in method.phrases:
            tokens = _terms(cue)
            if tokens <= words or len(tokens & words) >= max(2, len(tokens) - 1):
                concepts.add(method.id)
                break
    return concepts


def rank(
    text,
    target,
    inputs,
    budget,
    *,
    admitted=frozenset(),
    withdrawn=frozenset(),
    mode="hybrid",
):
    """Default empty admission. Frozen evaluation supplies only synthetic method IDs."""
    if type(text) is not str or not text.strip() or len(text) > 800:
        raise Refusal("query_bounds")
    if (
        target not in {"canvas", "svg"}
        or type(budget) is not int
        or not 1 <= budget <= 1000
    ):
        return {"outcome": "abstain", "reason": "capability", "methods": []}
    if not isinstance(inputs, (set, frozenset)) or not inputs <= {
        "seed",
        "field",
        "rules",
        "points",
        "shape",
        "motion",
    }:
        raise Refusal("unknown_input")
    if mode not in {"lexical", "facets", "hybrid"}:
        raise Refusal("ranking_mode")
    if not admitted <= CARDS.keys() or not withdrawn <= CARDS.keys():
        raise Refusal("unknown_method")
    words = _terms(text)
    concepts = _neighbors(text)
    matched = []
    for method in FIXTURES:
        if (
            method.id not in admitted
            or method.id in withdrawn
            or target not in method.targets
            or not method.inputs <= inputs
            or method.work > budget
        ):
            continue
        lexical = len(words & _terms(method.visual))
        # A match to a name carries little weight unless the prompt has at least one visual token.
        facets = method.id in concepts
        score = (
            lexical
            if mode == "lexical"
            else int(facets)
            if mode == "facets"
            else lexical + 5 * int(facets)
        )
        if score:
            matched.append((score, method))
    matched.sort(key=lambda pair: (-pair[0], pair[1].work, pair[1].id))
    methods = [
        {
            "id": m.id,
            "assumptions": m.assumptions,
            "failure": m.failure,
            "fallback": m.fallback,
            "workUnits": m.work,
            "locator": f"apps/technique-lab/techniques.py#fixture-{m.id}",
            "evidenceClass": "synthetic",
        }
        for _, m in matched[:3]
    ]
    return {
        "outcome": "found" if methods else "abstain",
        "reason": None if methods else "eligible_evidence_missing",
        "methods": methods,
    }
