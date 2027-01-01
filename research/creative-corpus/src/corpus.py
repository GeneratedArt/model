"""Versioned original corpus, permission filters, family grouping and bounded study export."""

from collections import Counter
from dataclasses import asdict, dataclass
import hashlib
from itertools import combinations
import os
import json
from pathlib import Path
import re
import sys
from stat import S_ISREG
from tempfile import TemporaryDirectory
from typing import Callable

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "evaluation/art-similarity/src"))

from similarity import describe, image_digest, compare, geometry_fingerprint
from programs import BRIEFS, METHODS, geometry, program, raster, svg

SCHEMA = "creative-corpus/1"
RENDERER = "original-pixel-centres/1"
PURPOSES = frozenset(
    {
        "index",
        "evaluate",
        "transform",
        "display",
        "store",
        "training",
        "publish",
        "commercial-publication",
    }
)
ID = re.compile(r"[a-z0-9][a-z0-9._:-]{0,127}")
METHOD_CONTEXT = {
    "branching": "d0l-rewriting",
    "field-flow": "gradient-noise",
    "packing": "poisson-disc",
    "checker": "elementary-automaton",
    "harmonics": "svg-arc",
    "sites": "delaunay-triangulation",
    "radial": "frame-indexed-replay",
    "distance": "signed-distance-box",
}
# Checked-in program structure is the oracle for this particular fixture, with contextual method citations.
REPOSITORY_REVISION = "84bdcb243e095a9819dd40fba02459227e1e6b96"


class Refusal(ValueError):
    """Stable corpus contract refusal."""


def seal(value) -> str:
    return (
        "sha256:"
        + hashlib.sha256(
            json.dumps(
                value,
                sort_keys=True,
                ensure_ascii=False,
                separators=(",", ":"),
                allow_nan=False,
            ).encode()
        ).hexdigest()
    )


@dataclass(frozen=True)
class Permission:
    purpose: str
    revision: str
    decision: str
    allowed: bool


@dataclass(frozen=True)
class Record:
    id: str
    family: str
    source_family: str
    author: str
    program_lineage: str
    seed_family: str
    paraphrase_family: str
    revision_family: str
    source_revision: str
    approved_brief_revision: str
    intent_origin: str
    language: str
    target: str
    seed: int
    program: str
    program_digest: str
    renderer: str
    render_digest: str
    geometry: tuple
    geometry_digest: str
    clock: tuple[int, int, int]
    frame_region: tuple[int, int, int, int, int]
    source_locator: str
    method_candidate: str
    permissions: tuple[Permission, ...]
    labels: dict
    evidence_class: str = "synthetic"


def _id(*parts):
    return seal(parts)[7:39]


def records() -> tuple[Record, ...]:
    original = []
    for family_index, family in enumerate(METHODS):
        for seed_index in range(2):
            seed = family_index * 11 + seed_index + 7
            stable = geometry(family, seed)
            source_revision = _id("source", family, 1)
            brief_revision = _id("brief", family, 1)
            permissions = tuple(
                Permission(
                    purpose,
                    source_revision,
                    f"fixture-{purpose}",
                    purpose in {"index", "evaluate", "transform", "display", "store"},
                )
                for purpose in sorted(PURPOSES)
            )
            for variant in ("expected", "defect", "repair"):
                result = geometry(family, seed, broken=variant == "defect")
                language = "javascript" if variant == "expected" else "python3"
                source = program(result, language)
                original.append(
                    Record(
                        id=_id(family, seed, variant, language),
                        family=family,
                        source_family=f"original-{family}",
                        author=f"synthetic-author-{family_index}",
                        program_lineage=f"lineage-{family}-{seed}",
                        seed_family=f"seed-family-{family}",
                        paraphrase_family=f"paraphrase-{family}",
                        revision_family=f"revision-family-{family}",
                        source_revision=source_revision,
                        approved_brief_revision=brief_revision,
                        intent_origin="explicit-synthetic",
                        language=language,
                        target=(
                            "node-js" if language == "javascript" else "python-stdlib"
                        ),
                        seed=seed,
                        program=source,
                        program_digest=seal(source),
                        renderer=RENDERER,
                        render_digest=image_digest(raster(result)),
                        geometry=result,
                        geometry_digest=geometry_fingerprint(result),
                        clock=(24, 1, 48),
                        frame_region=(0, 0, 0, 48, 48),
                        source_locator=f"knowledge/creative/cards/{METHOD_CONTEXT[family]}.json@{REPOSITORY_REVISION}",
                        method_candidate=METHOD_CONTEXT[family],
                        permissions=permissions,
                        labels={
                            "variant": variant,
                            "oracle": "fixed-first-primitive/1",
                            "expected_first": stable[0],
                            "observed_defect": variant == "defect",
                            "patch": (
                                {
                                    "primitive": 0,
                                    "from": geometry(family, seed, True)[0],
                                    "to": stable[0],
                                }
                                if variant == "repair"
                                else None
                            ),
                            "preserved": ["geometry[1:]", "clock", "palette", "brief"],
                            "source_note": "The method card is contextual. This study implements its own bounded geometry.",
                            "declared_losses": [
                                "static geometry only",
                                "integer-pixel reference without antialiasing",
                            ],
                        },
                    )
                )
    return tuple(original)


def validate(record: Record, enabled=frozenset({RENDERER})) -> None:
    if record.evidence_class != "synthetic" or record.family not in METHODS:
        raise Refusal("unsupported_evidence_class")
    identifiers = (
        record.id,
        record.source_family,
        record.author,
        record.program_lineage,
        record.seed_family,
        record.paraphrase_family,
        record.revision_family,
        record.source_revision,
        record.approved_brief_revision,
    )
    if any(
        not isinstance(value, str) or not ID.fullmatch(value) for value in identifiers
    ):
        raise Refusal("record_identity")
    if record.renderer != RENDERER or record.renderer not in enabled:
        raise Refusal("renderer_unavailable")
    if (record.language, record.target) not in {
        ("python3", "python-stdlib"),
        ("javascript", "node-js"),
    }:
        raise Refusal("target_unavailable")
    if type(record.seed) is not int or not 0 <= record.seed <= 2**32 - 1:
        raise Refusal("invalid_seed")
    if record.clock != (24, 1, 48) or record.frame_region != (0, 0, 0, 48, 48):
        raise Refusal("invalid_reference_clock")
    if (
        seal(record.program) != record.program_digest
        or len(record.program.encode()) > 32_000
        or record.program != program(record.geometry, record.language)
    ):
        raise Refusal("program_integrity")
    if (
        geometry_fingerprint(record.geometry) != record.geometry_digest
        or image_digest(raster(record.geometry)) != record.render_digest
    ):
        raise Refusal("render_integrity")
    if record.method_candidate != METHOD_CONTEXT[
        record.family
    ] or record.source_locator != (
        f"knowledge/creative/cards/{record.method_candidate}.json@{REPOSITORY_REVISION}"
    ):
        raise Refusal("source_locator")
    by_purpose = {grant.purpose: grant for grant in record.permissions}
    if set(by_purpose) != PURPOSES or len(by_purpose) != len(record.permissions):
        raise Refusal("purpose_contract")
    if any(
        grant.revision != record.source_revision
        or not ID.fullmatch(grant.decision)
        or type(grant.allowed) is not bool
        for grant in record.permissions
    ):
        raise Refusal("unbound_permission")


def manifest(records: tuple[Record, ...], requested=None, *, near=True):
    """Freeze groups before assigning them. Ambiguous perceptual links quarantine both sides."""
    if len(records) > 160:
        raise Refusal("corpus_limit")
    ordered = tuple(sorted(records, key=lambda record: record.id))
    ids = {record.id for record in ordered}
    if len(ids) != len(ordered):
        raise Refusal("duplicate_record")
    requested = {} if requested is None else requested
    if not set(requested) <= ids or any(
        v not in {"development", "evaluation", "future-training"}
        for v in requested.values()
    ):
        raise Refusal("partition_contract")
    parents = {record.id: record.id for record in ordered}
    lineage = {}
    seen = {}
    attributes = (
        "family",
        "source_family",
        "author",
        "program_lineage",
        "seed_family",
        "paraphrase_family",
        "revision_family",
        "source_revision",
        "approved_brief_revision",
        "program_digest",
        "geometry_digest",
        "render_digest",
    )

    def root(value):
        while parents[value] != value:
            parents[value] = parents[parents[value]]
            value = parents[value]
        return value

    def join(left, right):
        one, two = sorted((root(left), root(right)))
        parents[two] = one

    for record in ordered:
        validate(record)
        signature = (
            record.family,
            record.source_family,
            record.seed_family,
            record.seed,
        )
        old = lineage.setdefault(record.program_lineage, signature)
        if old != signature:
            raise Refusal("contradictory_lineage")
        for field in attributes:
            key = field, getattr(record, field)
            join(record.id, seen.setdefault(key, record.id))

    matches = set()
    if near:
        described = {
            r.id: describe(
                raster(r.geometry), r.program if r.language == "python3" else None
            )
            for r in ordered
        }
        for a, b in combinations(ordered, 2):
            if root(a.id) == root(b.id):
                continue
            reasons = compare(described[a.id], described[b.id], "dataset-exclusion")
            if "same-python-structure" in reasons:
                join(a.id, b.id)
            elif "near-perceptual" in reasons:
                matches.add((a.id, b.id))
    groups = {}
    for record in ordered:
        groups.setdefault(root(record.id), []).append(record.id)
    uncertain = {
        root(record)
        for pair in matches
        for record in pair
        if root(pair[0]) != root(pair[1])
    }
    assignments = {}
    for group, members in groups.items():
        labels = {requested[id_] for id_ in members if id_ in requested}
        if len(labels) > 1:
            raise Refusal("partition_leakage")
        partition = next(iter(labels), "development")
        if partition == "future-training":
            raise Refusal("training_disabled")
        if group in uncertain and partition == "evaluation":
            partition = "quarantine"
        for id_ in members:
            assignments[id_] = {"group": group, "partition": partition}
    body = {
        "version": SCHEMA,
        "evidenceClass": "synthetic",
        "privateHoldout": False,
        "assignments": assignments,
        "potentialDuplicates": len(matches),
        "uncertainFamilies": len(uncertain),
        "domains": dict(sorted(Counter(record.family for record in ordered).items())),
        "records": {record.id: seal(asdict(record)) for record in ordered},
    }
    return {**body, "digest": seal(body)}


@dataclass(frozen=True)
class Review:
    record: str
    case_digest: str
    reviewer: str
    rubric: str


@dataclass(frozen=True)
class Access:
    epoch: int | None
    split_digest: str
    authorized: Callable[[Record, Permission], bool]
    verify_review: Callable[[Review], bool] = lambda _review: False


def export(records, split, use, role, get_access, reviews=()):
    if use == "training" or role not in {"writer", "evaluator"}:
        raise Refusal("export_purpose")
    if (role == "writer" and use != "index") or (
        role == "evaluator" and use != "evaluate"
    ):
        raise Refusal("export_purpose")
    body = {key: value for key, value in split.items() if key != "digest"}
    if split.get("version") != SCHEMA or seal(body) != split.get("digest"):
        raise Refusal("split_integrity")
    access = get_access()
    if type(access.epoch) is not int or access.epoch < 0:
        raise Refusal("authority_unavailable")
    if access.split_digest != split["digest"]:
        raise Refusal("split_not_current")
    records = tuple(records)
    if len({record.id for record in records}) != len(records):
        raise Refusal("duplicate_record")
    reviews = tuple(reviews)
    if len({review.record for review in reviews}) != len(reviews):
        raise Refusal("conflicting_review")

    reviewed = {review.record: review for review in reviews}
    rows = []
    admitted = []
    for record in sorted(records, key=lambda item: item.id):
        if split["records"].get(record.id) != seal(asdict(record)):
            raise Refusal("split_integrity")
        partition = split["assignments"][record.id]["partition"]
        if partition != ("development" if role == "writer" else "evaluation"):
            continue
        permission = next(
            (p for p in record.permissions if p.purpose == use and p.allowed), None
        )
        if permission is None or access.authorized(record, permission) is not True:
            continue
        admitted.append((record, permission))
        row = {
            "id": record.id,
            "brief": BRIEFS[record.family],
            "briefRevision": record.approved_brief_revision,
            "language": record.language,
            "target": record.target,
            "program": record.program,
            "programDigest": record.program_digest,
            "renderer": record.renderer,
            "renderDigest": record.render_digest,
            "geometry": record.geometry,
            "clock": record.clock,
            "frameRegion": record.frame_region,
            "source": record.source_locator,
            "evidenceClass": record.evidence_class,
        }
        if role == "evaluator":
            review = reviewed.get(record.id)
            if (
                review is None
                or review.case_digest != split["records"][record.id]
                or (
                    not review.reviewer
                    or review.reviewer == record.author
                    or not review.rubric
                    or access.verify_review(review) is not True
                )
            ):
                raise Refusal("evaluation_label_unreviewed")
            row["privateLabel"] = json.loads(json.dumps(record.labels))
            row["judgeVersion"] = review.rubric
        rows.append(row)
    current = get_access()
    if (
        current.epoch != access.epoch
        or current.split_digest != access.split_digest
        or any(
            current.authorized(record, permission) is not True
            for record, permission in admitted
        )
    ):
        raise Refusal("authority_changed")
    return {
        "version": SCHEMA,
        "evidenceClass": "synthetic",
        "privateHoldout": False,
        "records": rows,
    }


RENDER_PURPOSES = frozenset({"index", "transform", "display", "store"})


def _may_render(access, fixture):
    return {
        grant.purpose
        for grant in fixture.permissions
        if grant.purpose in RENDER_PURPOSES
        and grant.allowed
        and access.authorized(fixture, grant) is True
    } == RENDER_PURPOSES


def materialize(fixtures, split, get_access, output: Path):
    """Render a fresh writer projection with separate transform, display and storage permission."""
    fixtures = tuple(fixtures)
    access = get_access()
    exported = export(fixtures, split, "index", "writer", get_access)
    lookup = {fixture.id: fixture for fixture in fixtures}
    rows = exported["records"]

    def may_render(current):
        if (
            current.epoch is None
            or current.epoch != access.epoch
            or (
                current.split_digest != access.split_digest
                or current.split_digest != split["digest"]
            )
        ):
            return False
        return all(_may_render(current, lookup[row["id"]]) for row in rows)

    if not may_render(access):
        raise Refusal("materialization_scope")
    if output.exists() or output.is_symlink():
        raise FileExistsError("materialization target already exists")
    with TemporaryDirectory(prefix="creative-corpus-", dir=output.parent) as temp:
        staging = Path(temp) / "complete"
        staging.mkdir(mode=0o700)
        for row in rows:
            path = staging / row["id"]
            shapes = row["geometry"]
            pixel_rows = raster(shapes)
            path.mkdir(mode=0o700)
            (path / "preview.svg").write_text(svg(shapes))
            (path / "reference.pgm").write_bytes(
                b"P5\n48 48\n255\n"
                + bytes(value for line in pixel_rows for value in line)
            )
            (
                path / ("study.py" if row["language"] == "python3" else "study.mjs")
            ).write_text(row["program"])
            (path / "record.json").write_text(
                json.dumps(row, indent=2, ensure_ascii=False) + "\n"
            )
        if not may_render(get_access()):
            raise Refusal("authority_changed")
        if output.exists() or output.is_symlink():
            raise FileExistsError("materialization target already exists")
        staging.rename(output)


def read_materialized_preview(directory: Path, fixture: Record, split, get_access):
    """Serve a bounded, integrity-checked SVG from a private export under current rights."""
    before = get_access()
    projection = export((fixture,), split, "index", "writer", get_access)

    def authorized(access):
        return (
            type(access.epoch) is int
            and access.epoch >= 0
            and access.epoch == before.epoch
            and access.split_digest == before.split_digest == split["digest"]
            and _may_render(access, fixture)
        )

    if (
        not projection["records"]
        or not authorized(before)
        or not authorized(get_access())
    ):
        return None
    if not ID.fullmatch(fixture.id):
        raise Refusal("record_identity")
    path = directory / fixture.id / "preview.svg"
    expected = svg(fixture.geometry).encode()
    # Check the final component without following a swapped symlink.
    try:
        with os.fdopen(
            os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb"
        ) as file:
            if not S_ISREG(os.fstat(file.fileno()).st_mode):
                raise Refusal("materialized_preview_unavailable")
            data = file.read(len(expected) + 1)
    except OSError:
        raise Refusal("materialized_preview_unavailable") from None
    if data != expected:
        raise Refusal("materialized_preview_integrity")
    if not authorized(get_access()):
        return None
    return data
