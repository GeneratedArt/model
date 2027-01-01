"""Structured, synthetic Artist System recipe intake. This layer has no execution port."""

from collections.abc import Callable
from dataclasses import dataclass
from hashlib import sha256
import json
import re

DIGEST = re.compile(r"sha256:[a-f0-9]{64}")
ENGINES = {"canvas": "canvas2d-v1", "p5": "p5-1.11.13", "svg": "svg-1.1", "three": "three-0.188.0"}
STRUCTURES = ("flow", "fold", "point_field")


class Refused(Exception):
    """Stable rule only. Never forwards model output or artist input."""


@dataclass(frozen=True)
class StudioRelease:
    system: str
    revision: int
    owner: str
    artifact: str
    model_card: str
    software_license: str
    artwork_license: str
    rights_digest: str
    permitted_purposes: frozenset[str]
    engines: frozenset[str]
    supersedes: str | None = None
    withdrawn: bool = False


@dataclass(frozen=True)
class Brief:
    system: str
    release: str
    engine: str
    engine_version: str
    seed: int
    palette: str
    density: int
    width: int
    height: int
    budget_ms: int
    purpose: str
    rights_digest: str
    assets: tuple[str, ...] = ()


def _digest(domain: str, fields: dict) -> str:
    text = json.dumps(fields, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)
    return "sha256:" + sha256((f"generatedart:{domain}/v1\n" + text).encode()).hexdigest()


def _release_record(release: StudioRelease) -> dict:
    return {
        **vars(release),
        "version": 1,
        "engines": sorted(release.engines),
        "permitted_purposes": sorted(release.permitted_purposes),
    }


def release_digest(release: StudioRelease) -> str:
    return _digest("studio-release", _release_record(release))


class Registry:
    def __init__(self) -> None:
        self._releases: dict[str, StudioRelease] = {}
        self._latest: dict[str, str] = {}
        self._withdrawn: set[str] = set()

    def register(self, release: StudioRelease) -> str:
        if (
            not all(type(token) is str and re.fullmatch(r"[a-z][a-z0-9-]{0,47}", token) for token in (release.system, release.owner))
            or type(release.revision) is not int
            or release.revision < 1
            or not all(type(value) is str and DIGEST.fullmatch(value) for value in (release.artifact, release.model_card, release.rights_digest))
            or not all(type(token) is str and re.fullmatch(r"[A-Za-z0-9.-]{1,80}", token) for token in (release.software_license, release.artwork_license))
            or type(release.permitted_purposes) is not frozenset
            or not release.permitted_purposes
            or not release.permitted_purposes <= {"evaluate", "display"}
            or type(release.engines) is not frozenset
            or not release.engines
            or not release.engines <= ENGINES.keys()
            or release.withdrawn is not False
        ):
            raise Refused("invalid_release")
        head = self._latest.get(release.system)
        previous = self._releases.get(head)
        if (
            release.supersedes != head
            or (previous is None and release.revision != 1)
            or (previous is not None and (release.revision != previous.revision + 1 or previous.owner != release.owner))
        ):
            raise Refused("broken_release_lineage")
        digest = release_digest(release)
        self._releases[digest] = release
        self._latest[release.system] = digest
        return digest

    def withdraw(self, digest: str) -> None:
        if digest not in self._releases:
            raise Refused("release_missing")
        self._withdrawn.add(digest)

    def snapshot(self) -> tuple[dict, str]:
        releases = sorted(self._releases.values(), key=lambda release: (release.system, release.revision))
        record = {"version": 1, "releases": [_release_record(release) for release in releases],
                  "withdrawn": sorted(self._withdrawn)}
        return record, _digest("studio-registry", record)

    @classmethod
    def restore(cls, record: object, expected_digest: str) -> "Registry":
        if (
            type(record) is not dict or record.keys() != {"version", "releases", "withdrawn"}
            or type(record["version"]) is not int or record["version"] != 1
            or type(record["releases"]) is not list or len(record["releases"]) > 1024
            or type(record["withdrawn"]) is not list or len(record["withdrawn"]) > len(record["releases"])
        ):
            raise Refused("invalid_registry_snapshot")
        restored = cls()
        for item in record["releases"]:
            if (
                type(item) is not dict or item.keys() != (StudioRelease.__dataclass_fields__.keys() | {"version"})
                or type(item["version"]) is not int or item["version"] != 1
                or any(type(item[key]) is not list or len(item[key]) > len(ENGINES)
                       or any(type(element) is not str for element in item[key])
                       for key in ("engines", "permitted_purposes"))
            ):
                raise Refused("invalid_registry_snapshot")
            fields = {key: value for key, value in item.items() if key != "version"}
            restored.register(StudioRelease(**{
                **fields, "engines": frozenset(fields["engines"]),
                "permitted_purposes": frozenset(fields["permitted_purposes"]),
            }))
        for digest in record["withdrawn"]:
            if type(digest) is not str:
                raise Refused("invalid_registry_snapshot")
            restored.withdraw(digest)
        canonical, digest = restored.snapshot()
        if canonical != record or digest != expected_digest:
            raise Refused("registry_snapshot_differs")
        return restored

    def verify(self, request: Brief, rights: Callable[[Brief], bool]) -> StudioRelease:
        if type(request.release) is not str:
            raise Refused("release_missing")
        release = self._releases.get(request.release)
        if release is None or release.system != request.system:
            raise Refused("release_missing")
        if request.release in self._withdrawn:
            raise Refused("release_withdrawn")
        if (
            type(request.engine) is not str
            or request.engine not in release.engines
            or ENGINES[request.engine] != request.engine_version
            or request.palette not in ("lagoon", "amber", "mono")
            or type(request.seed) is not int
            or not 0 <= request.seed <= 0xffffffff
            or any(type(value) is not int or not 8 <= value <= 512 for value in (request.width, request.height))
            or type(request.density) is not int
            or not 1 <= request.density <= 240
            or type(request.budget_ms) is not int
            or not 1 <= request.budget_ms <= 30_000
        ):
            raise Refused("unsupported_recipe")
        if type(request.assets) is not tuple or request.assets or type(request.purpose) is not str or request.purpose not in release.permitted_purposes:
            raise Refused("scope_denied")
        if request.rights_digest != release.rights_digest or rights(request) is not True:
            raise Refused("rights_denied")
        return release


def propose(
    registry: Registry,
    request: Brief,
    rights: Callable[[Brief], bool],
    injected: Callable[[Brief], object] | None = None,
) -> dict:
    release = registry.verify(request, rights)
    result = {"structure": "flow"} if injected is None else injected(request)
    if (type(result) is not dict or result.keys() != {"structure"}
            or type(result["structure"]) is not str or result["structure"] not in STRUCTURES):
        raise Refused("invalid_proposal")
    recipe = {
        "schema_version": 1,
        "evidence_class": "synthetic",
        "method": "deterministic" if injected is None else "injected_fixture",
        "artist_system": request.system,
        "release_digest": request.release,
        "model_artifact": release.artifact,
        "rights_digest": request.rights_digest,
        "purpose": request.purpose,
        "engine": request.engine,
        "engine_version": request.engine_version,
        "seed": request.seed,
        "parameters": {"density": request.density, "palette": request.palette},
        "output": {"width": request.width, "height": request.height},
        "budget_ms": request.budget_ms,
        "structure": result["structure"],
    }
    return {**recipe, "recipe_digest": _digest("artist-recipe", recipe),
            "manifest_digest": None, "artist_review": "pending"}
