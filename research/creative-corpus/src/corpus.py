"""Versioned original corpus, permission filters, family grouping and bounded study export."""

from collections import Counter
from dataclasses import asdict, dataclass
from datetime import datetime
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
from programs import BRIEFS, DESCRIPTIONS, METHODS, geometry, program, raster, svg

SCHEMA = "creative-corpus/2"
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
    "shader-tiles": "clip-depth-range",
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
    project: str
    captured_at: str
    license_ref: str
    parent_program: str | None
    evidence_class: str = "synthetic"


def _id(*parts):
    return seal(parts)[7:39]


def _labels(family, seed, variant, stable, result):
    return {
        "variant": variant,
        "oracle": "fixed-first-primitive/1",
        "expected_first": stable[0],
        "observed_defect": variant == "defect",
        "patch": (
            {"primitive": 0, "from": geometry(family, seed, True)[0], "to": stable[0]}
            if variant == "repair"
            else None
        ),
        "preserved": ["geometry[1:]", "clock", "palette", "brief"],
        "source_note": "The method card is contextual. This study implements its own bounded geometry.",
        "declared_losses": [
            "static geometry only",
            "integer-pixel reference without antialiasing",
            *(["no shader execution evidence"] if family == "shader-tiles" else []),
        ],
        "controls": {"primitive": 0, "xOffset": 5 if variant == "defect" else 0},
        "visualFeedback": {
            "invariant": "only the first primitive may change",
            "changedPrimitives": int(result[0] != stable[0]),
            "evidence": "independent-cpu-geometry",
        },
    }


def _captured_at(value):
    if not isinstance(value, str) or re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z", value) is None:
        raise Refusal("invalid_capture_time")
    try:
        datetime.fromisoformat(value)
    except ValueError:
        raise Refusal("invalid_capture_time") from None
    return value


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
                language = (
                    "wgsl" if family == "shader-tiles"
                    else "javascript" if variant == "expected"
                    else "python3"
                )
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
                            "webgpu-wgsl" if language == "wgsl"
                            else "node-js" if language == "javascript" else "python-stdlib"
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
                        labels=_labels(family, seed, variant, stable, result),
                        project=f"synthetic-project-{family_index}",
                        captured_at=f"2026-01-{family_index + 1:02d}T00:00:00.000Z",
                        license_ref="original-synthetic-purpose-grants/1",
                        parent_program=seal(program(geometry(family, seed, True), language))
                        if variant == "repair" else None,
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
        record.project,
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
        ("wgsl", "webgpu-wgsl"),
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
    _captured_at(record.captured_at)
    if record.license_ref != "original-synthetic-purpose-grants/1":
        raise Refusal("unrecognized_license")
    variant = record.labels.get("variant") if type(record.labels) is dict else None
    if variant not in ("expected", "defect", "repair"):
        raise Refusal("fixture_variant")
    stable = geometry(record.family, record.seed)
    result = geometry(record.family, record.seed, broken=variant == "defect")
    expected_parent = (
        seal(program(geometry(record.family, record.seed, True), record.language))
        if variant == "repair" else None
    )
    if record.geometry != result or record.parent_program != expected_parent or (
        record.labels != _labels(record.family, record.seed, variant, stable, result)
    ):
        raise Refusal("fixture_oracle_mismatch")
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
        v not in {"development", "validation", "evaluation", "private-evaluation", "future-training"}
        for v in requested.values()
    ):
        raise Refusal("partition_contract")
    if "private-evaluation" in requested.values():
        raise Refusal("private_holdout_unavailable")
    if "future-training" in requested.values():
        raise Refusal("training_disabled")
    if not near and any(label != "development" for label in requested.values()):
        raise Refusal("similarity_screening_required")
    parents = {record.id: record.id for record in ordered}
    lineage = {}
    seen = {}
    attributes = (
        "family",
        "source_family",
        "author",
        "project",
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
        if record.parent_program is not None:
            join(record.id, seen.setdefault(("program_digest", record.parent_program), record.id))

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
        if group in uncertain and partition in {"validation", "evaluation"}:
            partition = "quarantine"
        for id_ in members:
            assignments[id_] = {"group": group, "partition": partition}
    windows = {}
    for partition in ("development", "validation", "evaluation"):
        captures = [r.captured_at for r in ordered if assignments[r.id]["partition"] == partition]
        if captures:
            windows[partition] = [min(captures), max(captures)]
    intervals = tuple(windows.values())
    if any(left[1] >= right[0] for left, right in zip(intervals, intervals[1:])):
        raise Refusal("chronological_leakage")
    body = {
        "version": SCHEMA,
        "evidenceClass": "synthetic",
        "privateHoldout": False,
        "captureWindows": windows,
        "assignments": assignments,
        "potentialDuplicates": len(matches),
        "uncertainFamilies": len(uncertain),
        "domains": dict(sorted(Counter(record.family for record in ordered).items())),
        "licenses": dict(sorted(Counter(record.license_ref for record in ordered).items())),
        "partitionCounts": dict(sorted(Counter(row["partition"] for row in assignments.values()).items())),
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


def _projection(role, use, partition):
    if role == "writer" and use == "index" and partition in (None, "development"):
        return "development"
    if role == "evaluator" and use == "evaluate" and partition in (None, "evaluation", "validation"):
        return partition or "evaluation"
    raise Refusal("export_purpose")


def export(records, split, use, role, get_access, reviews=(), *, partition=None):
    partition = _projection(role, use, partition)
    if type(split) is not dict or set(split) != {
        "version", "evidenceClass", "privateHoldout", "captureWindows", "assignments",
        "potentialDuplicates", "uncertainFamilies", "domains", "licenses", "partitionCounts",
        "records", "digest",
    }:
        raise Refusal("split_integrity")
    body = {key: value for key, value in split.items() if key != "digest"}
    if (
        split["version"] != SCHEMA or split["evidenceClass"] != "synthetic"
        or split["privateHoldout"] is not False or seal(body) != split["digest"]
        or type(split["assignments"]) is not dict or type(split["records"]) is not dict
    ):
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
    accepted_reviews = []
    for record in sorted(records, key=lambda item: item.id):
        if split["records"].get(record.id) != seal(asdict(record)):
            raise Refusal("split_integrity")
        assignment = split["assignments"].get(record.id)
        if type(assignment) is not dict or set(assignment) != {"group", "partition"} or assignment["partition"] not in (
            "development", "validation", "evaluation", "quarantine",
        ):
            raise Refusal("split_integrity")
        if assignment["partition"] != partition:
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
            "licenseRef": record.license_ref,
            "method": record.method_candidate,
            "algorithm": DESCRIPTIONS[record.family],
            "constraints": {"keep": ["clock", "palette", "brief"], "viewport": [48, 48]},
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
            accepted_reviews.append(review)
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
        or any(current.verify_review(review) is not True for review in accepted_reviews)
    ):
        raise Refusal("authority_changed")
    body = {
        "version": SCHEMA,
        "evidenceClass": "synthetic",
        "privateHoldout": False,
        "records": rows,
    }
    card = {
        "schema": "creative-dataset-card/1",
        "datasetVersion": SCHEMA,
        "evidenceClass": "synthetic",
        "partition": partition,
        "purpose": use,
        "privateHoldout": False,
        "training": "disabled",
        "labelAccess": "independent-review-required" if role == "evaluator" else "omitted",
        "recordCount": len(rows),
        "domains": dict(sorted(Counter(record.family for record, _ in admitted).items())),
        "licenses": dict(sorted(Counter(record.license_ref for record, _ in admitted).items())),
        "languages": dict(sorted(Counter(row["language"] for row in rows).items())),
        "renderEvidence": "synthetic-cpu-pixel-oracle",
        "splitDigest": access.split_digest,
        "authorityEpoch": access.epoch,
        "projectionDigest": seal(body),
    }
    return {**body, "card": {**card, "digest": seal(card)}}


def _may_render(access, fixture, use):
    purposes = {use, "transform", "display", "store"}
    return {
        grant.purpose
        for grant in fixture.permissions
        if grant.purpose in purposes
        and grant.allowed
        and access.authorized(fixture, grant) is True
    } == purposes


def _json_bytes(value):
    return (json.dumps(value, indent=2, ensure_ascii=False) + "\n").encode()


def _artifacts(row):
    shapes = row["geometry"]
    pixels = raster(shapes)
    suffix = {"javascript": "mjs", "python3": "py", "wgsl": "wgsl"}[row["language"]]
    return {
        "preview.svg": svg(shapes).encode(),
        "reference.pgm": b"P5\n48 48\n255\n" + bytes(value for line in pixels for value in line),
        f"study.{suffix}": row["program"].encode(),
        "record.json": _json_bytes(row),
    }


def _private_target(output):
    parent = output.parent.resolve(strict=True)
    for ancestor in (parent, *parent.parents):
        if (ancestor / ".git").exists() or (ancestor / ".git").is_symlink():
            raise Refusal("corpus_export_inside_git")


def materialize(fixtures, split, get_access, output: Path, *,
                role="writer", use="index", partition=None, reviews=()):
    """Publish a new, owner-only directory from the current authorized projection."""
    _private_target(output)
    fixtures = tuple(fixtures)
    reviews = tuple(reviews)
    exported = export(fixtures, split, use, role, get_access, reviews, partition=partition)
    lookup = {fixture.id: fixture for fixture in fixtures}
    rows = exported["records"]
    card = exported["card"]

    def may_render(current):
        return (
            current.epoch == card["authorityEpoch"]
            and current.split_digest == card["splitDigest"]
            and all(_may_render(current, lookup[row["id"]], use) for row in rows)
        )

    if not may_render(get_access()):
        raise Refusal("materialization_scope")
    if output.exists() or output.is_symlink():
        raise FileExistsError("materialization target already exists")
    with TemporaryDirectory(prefix="creative-corpus-", dir=output.parent) as temp:
        staging = Path(temp) / "complete"
        staging.mkdir(mode=0o700)
        (staging / "dataset-card.json").write_bytes(_json_bytes(card))
        for row in rows:
            path = staging / row["id"]
            path.mkdir(mode=0o700)
            for name, contents in _artifacts(row).items():
                (path / name).write_bytes(contents)
        if not may_render(get_access()) or export(
            fixtures, split, use, role, get_access, reviews, partition=partition,
        ) != exported:
            raise Refusal("authority_changed")
        if output.exists() or output.is_symlink():
            raise FileExistsError("materialization target already exists")
        staging.rename(output)


def _read_local(directory, name, limit):
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    with os.fdopen(fd, "rb") as file:
        if not S_ISREG(os.fstat(file.fileno()).st_mode):
            raise Refusal("materialized_artifact_unavailable")
        return file.read(limit + 1)


def _matches_card(root, current):
    try:
        stored = json.loads(_read_local(root, "dataset-card.json", 32_000))
        if type(stored) is not dict or set(stored) != set(current):
            return False
        return (
            stored["digest"] == seal({key: value for key, value in stored.items() if key != "digest"})
            and all(stored[key] == current[key] for key in ("schema", "datasetVersion", "purpose",
                                                           "partition", "splitDigest", "authorityEpoch"))
        )
    except (OSError, ValueError, RecursionError):
        return False


def read_materialized_artifact(directory: Path, fixture: Record, split, get_access, name,
                               *, role="writer", use="index", partition=None, reviews=()):
    """Check current rights, scope and exact bytes when reopening any private corpus artifact."""
    reviews = tuple(reviews)
    projection = export((fixture,), split, use, role, get_access, reviews, partition=partition)
    card = projection["card"]

    def authorized(access):
        return (
            type(access.epoch) is int
            and access.epoch == card["authorityEpoch"]
            and access.split_digest == card["splitDigest"]
            and _may_render(access, fixture, use)
        )

    if not projection["records"] or not authorized(get_access()):
        return None
    if not ID.fullmatch(fixture.id):
        raise Refusal("record_identity")
    expected = _artifacts(projection["records"][0]).get(name)
    if expected is None:
        raise Refusal("unknown_materialized_artifact")
    flags = os.O_DIRECTORY | os.O_NOFOLLOW
    try:
        root = os.open(directory, flags)
        try:
            if not _matches_card(root, card):
                return None
            case = os.open(fixture.id, flags, dir_fd=root)
            try:
                data = _read_local(case, name, len(expected))
            finally:
                os.close(case)
        finally:
            os.close(root)
    except OSError:
        raise Refusal("materialized_artifact_unavailable") from None
    if data != expected:
        raise Refusal("materialized_artifact_integrity")
    if not authorized(get_access()) or export(
        (fixture,), split, use, role, get_access, reviews, partition=partition,
    ) != projection:
        return None
    return data


def read_materialized_preview(directory: Path, fixture: Record, split, get_access):
    return read_materialized_artifact(directory, fixture, split, get_access, "preview.svg")
