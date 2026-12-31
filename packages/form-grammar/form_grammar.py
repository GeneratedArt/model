"""Bounded editable operators for original geometry and explicitly contemporary readings."""

from __future__ import annotations

from dataclasses import dataclass
from html import escape
import re


class Refusal(ValueError):
    """Stable planner refusal code."""


@dataclass(frozen=True)
class Operator:
    minimum: int
    maximum: int
    default: int
    metric: str


OPERATORS: dict[str, Operator] = {
    "proportion": Operator(45, 170, 100, "width-to-height"),
    "axis": Operator(-120, 120, 0, "principal-axis-offset"),
    "grid": Operator(2, 12, 4, "bay-count"),
    "viewpoint": Operator(-60, 60, 0, "horizontal-plane-offset"),
    "mass": Operator(20, 85, 55, "filled-share"),
    "repetition": Operator(1, 16, 5, "repeat-count"),
    "line-weight": Operator(1, 8, 2, "stroke-width"),
    "material": Operator(0, 3, 0, "material-cue-index"),
    "light": Operator(0, 4, 2, "light-band-count"),
    "negative-space": Operator(36, 140, 70, "outer-inset"),
    "texture": Operator(0, 14, 4, "grain-count"),
    "ornament": Operator(0, 12, 4, "margin-motif-count"),
    "gesture": Operator(0, 96, 28, "bend-amount"),
    "hierarchy": Operator(18, 54, 35, "title-scale"),
    "rhythm": Operator(0, 48, 11, "repeat-step-variation"),
}
PROFILES = {
    "axial": {
        "axis": 0,
        "grid": 4,
        "viewpoint": 0,
        "mass": 62,
        "gesture": 12,
        "rhythm": 0,
    },
    "offset": {
        "axis": 78,
        "grid": 3,
        "viewpoint": 35,
        "mass": 48,
        "gesture": 35,
        "rhythm": 22,
    },
    "serial": {
        "axis": -30,
        "grid": 7,
        "viewpoint": -18,
        "mass": 35,
        "repetition": 9,
        "rhythm": 5,
    },
}
CONTEXT = frozenset({"contemporary", "historical-study"})
DEFAULT_PALETTE = ("#faf4e5", "#192b2d", "#3c716e", "#be592f", "#d9a453", "#e7d5ad")
SAFE_ID = re.compile(r"[a-z0-9][a-z0-9-]{0,95}")
AVOIDED = frozenset(
    {"copy-artwork", "historical-reconstruction", "ceremonial-motif", "recursive"}
)
OBSERVATION_BINDINGS = {
    "proportion": {
        "vitruvius-temple-proportion",
        "met-renaissance-lead",
        "met-mannerism-lead",
    },
    "axis": {"met-neoclassic-lead"},
    "viewpoint": {"met-scroll-lead", "moma-perspective-lead"},
    "gesture": {"smarthistory-baroque-lead", "met-surrealism-lead"},
    "rhythm": {"moma-kinetic-lead"},
}


def check_id(text):
    if type(text) is not str or SAFE_ID.fullmatch(text) is None:
        raise Refusal("invalid_identity")
    return text


def bounded(value, lo, hi, rule="operator_bounds"):
    if type(value) not in (int, float) or not lo <= value <= hi:
        raise Refusal(rule)
    return float(value)


@dataclass(frozen=True)
class Primitive:
    id: str
    shape: str
    coordinates: tuple[float, ...]
    color: int
    layer: str
    stroke: float = 0
    text: str | None = None

    def __post_init__(self):
        check_id(self.id)
        check_id(self.layer)
        if (
            type(self.color) is not int
            or not 0 <= self.color < len(DEFAULT_PALETTE)
            or len(self.coordinates) > 512
            or not self.coordinates
        ):
            raise Refusal("primitive_bounds")
        for coord in self.coordinates:
            bounded(coord, -8192, 8192)
        bounded(self.stroke, 0, 96)
        n = len(self.coordinates)
        valid = (
            (
                self.shape == "rect"
                and n == 4
                and self.coordinates[2] > 0
                and self.coordinates[3] > 0
            )
            or (self.shape == "circle" and n == 3 and self.coordinates[2] > 0)
            or (self.shape == "line" and n >= 4 and n % 2 == 0 and self.stroke > 0)
            or (self.shape == "polygon" and n >= 6 and n % 2 == 0)
            or (self.shape == "label" and n == 3 and self.coordinates[2] > 0)
        )
        if not valid or (self.shape == "label") != (self.text is not None):
            raise Refusal("primitive_shape")
        if self.text is not None and (
            not isinstance(self.text, str) or len(self.text) > 150
        ):
            raise Refusal("text_budget")


@dataclass(frozen=True)
class Plan:
    version: int
    profile: str
    context: str
    controls: tuple[tuple[str, int], ...]
    locked: tuple[str, ...]
    observations: tuple[tuple[str, str], ...]
    hybrid: bool


def plan(request, graph=None):
    if type(request) is not dict or set(request) != {
        "version",
        "profile",
        "context",
        "requested",
        "required",
        "locks",
        "bindings",
        "subject",
    }:
        raise Refusal("recipe_fields")
    if type(request["version"]) is not int or request["version"] != 1:
        raise Refusal("recipe_version")
    if type(request["subject"]) is not str:
        raise Refusal("unknown_subject")
    if request["subject"] in AVOIDED:
        raise Refusal("ineligible_subject")
    if request["subject"] != "courtyard-marker":
        raise Refusal("unknown_subject")
    profile = request["profile"]
    context = request["context"]
    if (
        type(profile) is not str
        or profile not in PROFILES
        or type(context) is not str
        or context not in CONTEXT
    ):
        raise Refusal("unknown_profile")
    values = {k: o.default for k, o in OPERATORS.items()} | PROFILES[profile]
    records = {}
    for key in ("requested", "required", "locks"):
        group = request[key]
        if type(group) is not dict or len(group) > len(OPERATORS):
            raise Refusal("operator_budget")
        for name, value in group.items():
            if name not in OPERATORS or type(value) is not int:
                raise Refusal("unknown_operator")
            operator = OPERATORS[name]
            bounded(value, operator.minimum, operator.maximum)
        records[key] = group
    protected = {**records["required"], **records["locks"]}
    for group in (records["requested"], records["required"]):
        if any(
            name in protected and value != protected[name]
            for name, value in group.items()
        ):
            raise Refusal("protected_control_conflict")
    values.update(records["requested"])
    values.update(protected)
    if 720 - 2 * values["negative-space"] < values["grid"] * (
        36 + values["line-weight"]
    ):
        raise Refusal("incompatible_spatial_rules")
    bindings = request["bindings"]
    if type(bindings) is not dict or len(bindings) > len(OPERATORS):
        raise Refusal("source_binding_budget")
    if context == "historical-study" and not bindings:
        raise Refusal("no_reviewed_observation")
    if bindings and graph is None:
        raise Refusal("evidence_required")
    subjects = set()
    for operator, claim in bindings.items():
        check_id(claim)
        if operator not in OPERATORS or claim not in graph.claims:
            raise Refusal("unknown_binding")
        if claim not in OBSERVATION_BINDINGS.get(operator, set()):
            raise Refusal("observation_operator_mismatch")
        if (
            graph.state(claim) != "approved"
            or graph.claims[claim].relation != "historical-context"
        ):
            raise Refusal("observation_not_eligible")
        subjects.add(graph.claims[claim].subject)
    if context == "historical-study" and len(subjects) > 1:
        raise Refusal("hybrid_requires_contemporary_label")
    return Plan(
        1,
        profile,
        context,
        tuple(sorted(values.items())),
        tuple(sorted(protected)),
        tuple(sorted(bindings.items())),
        len(subjects) > 1,
    )


def metrics(recipe):
    v = dict(recipe.controls)
    return {operator.metric: v[name] for name, operator in OPERATORS.items()}


def original(profile="axial", **changes):
    return plan(
        {
            "version": 1,
            "profile": profile,
            "context": "contemporary",
            "requested": changes,
            "required": {},
            "locks": {},
            "bindings": {},
            "subject": "courtyard-marker",
        }
    )


def diagram(recipe: Plan):
    c = dict(recipe.controls)
    border = c["negative-space"]
    x = 360 + c["axis"]
    w = 2 * c["proportion"]
    y = 188
    h = 95 + c["mass"]
    detail = (
        Primitive(
            "title",
            "label",
            (border, 76, c["hierarchy"]),
            1,
            "type",
            text="A place to pause",
        ),
        Primitive("court", "rect", (border, 130, 720 - 2 * border, 250), 5, "field"),
        Primitive(
            "marker",
            "polygon",
            (
                x - w / 2,
                y,
                x + w / 2,
                y + c["viewpoint"],
                x + w / 2,
                y + h,
                x - w / 2,
                y + h,
            ),
            2,
            "object",
        ),
        Primitive(
            "horizon",
            "line",
            (border, y + 102, 720 - border, y + 102),
            1,
            "perspective",
            c["line-weight"],
        ),
        Primitive(
            "gesture",
            "line",
            (
                border,
                314,
                x - 78,
                314 - c["gesture"],
                x + 32,
                322,
                x + w / 2,
                300 + c["gesture"] * 0.3,
            ),
            3,
            "gesture",
            c["line-weight"],
        ),
    )
    grid = tuple(
        Primitive(
            f"bay-{i}",
            "line",
            (
                border + i * (720 - 2 * border) / c["grid"],
                140,
                border + i * (720 - 2 * border) / c["grid"],
                364,
            ),
            1,
            "grid",
            1,
        )
        for i in range(c["grid"] + 1)
    )
    repeats = tuple(
        Primitive(
            f"repeat-{i}",
            "circle",
            (
                border + (i + 0.5) * (720 - 2 * border) / c["repetition"],
                403 + (i % 3) * c["rhythm"] * 0.2,
                6 + c["material"],
            ),
            3,
            "rhythm",
        )
        for i in range(c["repetition"])
    )
    lights = tuple(
        Primitive(
            f"light-{i}",
            "rect",
            (x - w / 2 + 8 + i * 12, y + 10, 5, h - 20),
            4,
            "lighting",
        )
        for i in range(c["light"])
    )
    texture = tuple(
        Primitive(
            f"texture-{i}",
            "line",
            (x - w / 2 + 12, y + 26 + i * 7, x + w / 2 - 12, y + 26 + i * 7),
            1,
            "texture",
            0.5,
        )
        for i in range(c["texture"])
    )
    ornaments = tuple(
        Primitive(
            f"ornament-{i}",
            "polygon",
            (
                border + i * 13,
                106,
                border + i * 13 + 5,
                98,
                border + i * 13 + 10,
                106,
                border + i * 13 + 5,
                114,
            ),
            2,
            "ornament",
        )
        for i in range(c["ornament"])
    )
    return detail[:2] + grid + detail[2:] + lights + texture + ornaments + repeats


def pathdata(points, first="M"):
    return " ".join(
        (first if i == 0 else "L") + f"{x:.3f} {y:.3f}"
        for i, (x, y) in enumerate(zip(points[::2], points[1::2]))
    )


def svg(primitives, title, *, width=720, height=460):
    bounded(width, 32, 2048)
    bounded(height, 32, 2048)
    if not isinstance(title, str) or len(title) > 160 or len(primitives) > 20_000:
        raise Refusal("svg_budget")
    known = set()
    labels = []
    body = []
    for p in primitives:
        if p.id in known:
            raise Refusal("duplicate_primitive")
        known.add(p.id)
        data = f'id="{p.id}" data-layer="{p.layer}"'
        col = DEFAULT_PALETTE[p.color]
        v = p.coordinates
        if p.shape == "label":
            x, y, size = v
            labels.append(
                f'<text {data} x="{x:.3f}" y="{y:.3f}" fill="{col}" font-size="{size:.2f}">{escape(p.text)}</text>'
            )
        elif p.shape == "rect":
            x, y, w, h = v
            body.append(
                f'<rect {data} x="{x:.3f}" y="{y:.3f}" width="{w:.3f}" height="{h:.3f}" fill="{col}"/>'
            )
        elif p.shape == "circle":
            x, y, r = v
            body.append(
                f'<circle {data} cx="{x:.3f}" cy="{y:.3f}" r="{r:.3f}" fill="{col}"/>'
            )
        elif p.shape == "line":
            body.append(
                f'<path {data} d="{pathdata(v)}" fill="none" stroke="{col}" stroke-width="{p.stroke:.2f}" stroke-linejoin="round"/>'
            )
        else:
            body.append(f'<path {data} d="{pathdata(v)}Z" fill="{col}"/>')
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" viewBox="0 0 {width} {height}"'
        f' role="img" aria-labelledby="study-title"><title id="study-title">{escape(title)}</title>'
        f'<rect width="100%" height="100%" fill="{DEFAULT_PALETTE[0]}"/>'
        + "".join(body)
        + '<g font-family="system-ui,sans-serif">'
        + "".join(labels)
        + "</g></svg>\n"
    )


def receipt(recipe):
    return {
        "version": 1,
        "evidenceClass": "synthetic",
        "subject": "courtyard-marker",
        "profile": recipe.profile,
        "artistMode": recipe.context,
        "controls": dict(recipe.controls),
        "locked": recipe.locked,
        "historicalObservations": dict(recipe.observations),
        "contemporaryHybrid": recipe.hybrid,
        "geometry": "original",
        "constructionApproval": False,
    }
