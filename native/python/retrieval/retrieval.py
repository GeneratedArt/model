"""Authorization-scoped ranker over chunks supplied by the authoritative repository index."""

from collections import Counter
from dataclasses import dataclass
import hashlib
import json
import math
import os
from pathlib import Path
import re
import tempfile
from typing import Callable

VERSION = "repo-retrieval/1"
LIMIT = 10_000
SHA = re.compile(r"[0-9a-f]{40}")
DIGEST = re.compile(r"sha256:[0-9a-f]{64}")
TOKEN = re.compile(r"[a-zA-Z0-9._:-]{1,128}")
CLASSES = ("public", "internal", "private", "restricted")
MODES = {"lexical", "symbol", "dense", "fusion", "rerank-10", "rerank-25"}


class Refusal(ValueError):
    """Stable public refusal code."""


def digest(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def seal(value):
    return digest(
        json.dumps(
            value,
            sort_keys=True,
            ensure_ascii=False,
            separators=(",", ":"),
            allow_nan=False,
        ).encode()
    )


def tokenize(value):
    value = re.sub(r"(?<=[a-z0-9])(?=[A-Z])", " ", value)
    return re.findall(r"[^\W_]+", value.casefold())[:4096]


def safe_path(path):
    return (
        type(path) is str
        and 0 < len(path) <= 512
        and "\\" not in path
        and not any(p in {"", ".", "..", ".git"} for p in path.split("/"))
        and not any(ord(c) < 32 for c in path)
    )


@dataclass(frozen=True)
class Scope:
    repository_id: int
    namespace: str
    revision: str
    purpose: str
    at: str
    classification: str = "public"


@dataclass(frozen=True)
class Source:
    id: str
    repository_id: int
    namespace: str
    revision: str
    path: str
    blob: str
    start: int
    end: int
    symbol: str
    digest: str
    purposes: tuple[str, ...]
    expires: str | None
    classification: str = "public"


@dataclass(frozen=True)
class Candidate:
    source: Source
    load: Callable[[], str]


@dataclass(frozen=True)
class View:
    epoch: str | None
    permits: Callable[[Source], bool]


def instant(value):
    if (
        type(value) is not str
        or re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z", value) is None
    ):
        return False
    from datetime import datetime

    try:
        return (
            datetime.fromisoformat(value)
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z")
            == value
        )
    except ValueError:
        return False


def relevant(source, scope, view):
    return (
        source.repository_id == scope.repository_id
        and source.namespace == scope.namespace
        and source.revision == scope.revision
        and scope.purpose in source.purposes
        and source.classification in CLASSES
        and CLASSES.index(source.classification) <= CLASSES.index(scope.classification)
        and (
            source.expires is None
            or (instant(source.expires) and scope.at < source.expires)
        )
        and view.permits(source) is True
    )


def locator(source):
    return {
        "id": source.id,
        "repositoryId": source.repository_id,
        "namespace": source.namespace,
        "revision": source.revision,
        "path": source.path,
        "blob": source.blob,
        "start": source.start,
        "end": source.end,
        "symbol": source.symbol,
        "digest": source.digest,
    }


def validate(source):
    if (
        type(source.repository_id) is not int
        or source.repository_id < 1
        or not TOKEN.fullmatch(source.namespace)
        or not TOKEN.fullmatch(source.id)
        or not SHA.fullmatch(source.revision)
        or not SHA.fullmatch(source.blob)
        or not DIGEST.fullmatch(source.digest)
        or not safe_path(source.path)
        or not 1 <= source.start <= source.end
        or source.end - source.start > 200
        or len(source.symbol) > 160
        or len(source.purposes) > 16
        or any(not TOKEN.fullmatch(p) for p in source.purposes)
    ):
        raise Refusal("invalid_source_metadata")


def lexical(query, words, sources):
    wanted = set(tokenize(query))
    n = len(words)
    if not n:
        return {}
    average = sum(sum(row.values()) for row in words) / n or 1
    df = Counter(term for row in words for term in wanted & row.keys())
    score = {}
    for source, row in zip(sources, words):
        length = sum(row.values())
        denom = 1.2 * (0.25 + 0.75 * length / average)
        score[source.id] = sum(
            math.log(1 + (n - df[term] + 0.5) / (df[term] + 0.5))
            * row[term]
            * 2.2
            / (row[term] + denom)
            for term in wanted & row.keys()
        )
    return score


def ranked(scores):
    return sorted(
        (key for key, value in scores.items() if value > 0),
        key=lambda key: (-scores[key], key),
    )


def semantic(query, sources, texts, embed, require):
    def vector(value):
        result = embed(value)
        if (
            not isinstance(result, (tuple, list))
            or not 1 <= len(result) <= 512
            or any(
                type(x) not in (int, float) or not math.isfinite(x) or abs(x) > 1e6
                for x in result
            )
        ):
            raise Refusal("invalid_local_vector")
        length = math.sqrt(sum(x * x for x in result))
        return tuple(x / length if length else 0 for x in result)

    wanted = vector(query)
    values = {}
    for source, data in zip(sources, texts):
        require(source)
        candidate = vector(data)
        if len(candidate) != len(wanted):
            raise Refusal("local_vector_dimension")
        values[source.id] = sum(x * y for x, y in zip(wanted, candidate))
    return values


def search(
    query, candidates, scope, get_view, mode="lexical", local=None, rerank=None, limit=5,
    require_local=False,
):
    if (
        mode not in MODES
        or type(query) is not str
        or not query.strip()
        or len(query) > 800
        or (type(limit) is not int or not 1 <= limit <= 25)
        or scope.classification not in CLASSES
        or not instant(scope.at)
    ):
        raise Refusal("invalid_query")
    if require_local and (local is None or (mode.startswith("rerank-") and rerank is None)):
        raise Refusal("local_semantic_unavailable")
    candidates = tuple(candidates)
    if len(candidates) > LIMIT:
        raise Refusal("corpus_budget")
    start = get_view()
    if type(start.epoch) is not str or not TOKEN.fullmatch(start.epoch):
        raise Refusal("authority_unavailable")

    def require(source=None):
        current = get_view()
        if current.epoch != start.epoch or (
            source is not None and not relevant(source, scope, current)
        ):
            raise Refusal("permissions_changed")
        return current

    rows = []
    known = set()
    total_bytes = 0
    for candidate in candidates:
        source = candidate.source
        validate(source)
        if not relevant(source, scope, start):
            continue
        if source.id in known:
            raise Refusal("duplicate_source")
        known.add(source.id)
        require(source)
        text = candidate.load()
        require(source)
        if type(text) is not str:
            raise Refusal("inconsistent_source_bytes")
        encoded = text.encode()
        total_bytes += len(encoded)
        if len(encoded) > 60_000 or digest(encoded) != source.digest:
            raise Refusal("inconsistent_source_bytes")
        if total_bytes > 24 * 1024 * 1024:
            raise Refusal("corpus_byte_budget")
        rows.append((source, text))
    sources = [source for source, _ in rows]
    texts = [data for _, data in rows]
    ranged = {source.id: (source, text) for source, text in rows}
    lex = lexical(
        query,
        [
            Counter(tokenize(data) + tokenize(src.symbol) + tokenize(src.path))
            for src, data in rows
        ],
        sources,
    )
    qwords = set(tokenize(query))
    symbols = {src.id: len(qwords & set(tokenize(src.symbol))) for src in sources}
    lists = [ranked(lex), ranked(symbols)]
    if mode in {"dense", "fusion", "rerank-10", "rerank-25"} and local is not None:
        try:
            require()
            values = semantic(query, sources, texts, local, require)
        except Refusal as error:
            if str(error) == "permissions_changed":
                raise
            if mode == "dense" or require_local:
                raise Refusal("local_semantic_unavailable") from None
        except (OSError, RuntimeError):
            if mode == "dense" or require_local:
                raise Refusal("local_semantic_unavailable") from None
        else:
            lists.append(ranked(values))
    if mode == "dense" and len(lists) < 3:
        raise Refusal("local_semantic_unavailable")
    if mode in {"lexical", "symbol", "dense"}:
        ordered = lists[{"lexical": 0, "symbol": 1, "dense": 2}[mode]]
    else:
        fused = Counter()
        for group in lists:
            for i, key in enumerate(group):
                fused[key] += 1 / (61 + i)
        ordered = ranked(fused)
        if rerank is not None and mode.startswith("rerank-"):
            top = int(mode.split("-")[1])
            try:
                reweighted = {}
                for key in ordered[:top]:
                    source, text = ranged[key]
                    require(source)
                    reweighted[key] = rerank(query, text)
                    require(source)
                if any(
                    type(n) not in (float, int) or not math.isfinite(n)
                    for n in reweighted.values()
                ):
                    raise Refusal("invalid_local_rank")
                ordered[:top] = sorted(
                    ordered[:top], key=lambda k: (-reweighted[k], -fused[k], k)
                )
            except Refusal as error:
                if str(error) == "permissions_changed" or require_local:
                    raise
            except (OSError, RuntimeError):
                if require_local:
                    raise Refusal("local_reranking_unavailable") from None
    end = require()
    hits = []
    for key in ordered:
        source, _ = ranged[key]
        if not relevant(source, scope, end):
            raise Refusal("permissions_changed")
        if any(
            source.path == s.path and source.start <= s.end and s.start <= source.end
            for s in hits
        ):
            continue
        hits.append(source)
        if len(hits) >= limit:
            break
    require()
    return {
        "version": VERSION,
        "mode": mode,
        "hits": [locator(source) for source in hits],
    }


class FeatureCache:
    """Optional derived vector cache. No source text is stored and it cannot authorize retrieval."""

    def __init__(self, path: Path):
        if not path.is_absolute():
            raise Refusal("private_cache_path_required")
        parent_path = path.parent.resolve()
        for parent in (parent_path, *parent_path.parents):
            if (parent / ".git").exists():
                raise Refusal("cache_inside_checkout")
        self.path = parent_path / path.name
        if self.path.is_symlink():
            raise Refusal("private_cache_path_required")

    def replace(self, identity, vectors):
        if len(vectors) > LIMIT or any(
            not TOKEN.fullmatch(key)
            or not isinstance(vector, (list, tuple))
            or not 1 <= len(vector) <= 512
            or any(type(x) not in (int, float) or not -1e6 <= x <= 1e6 for x in vector)
            for key, vector in vectors.items()
        ):
            raise Refusal("invalid_feature_cache")
        with tempfile.NamedTemporaryFile(
            mode="w", dir=self.path.parent, delete=False
        ) as target:
            name = Path(target.name)
            try:
                json.dump(
                    {
                        "version": VERSION,
                        "identity": seal(identity),
                        "vectors": vectors,
                    },
                    target,
                    allow_nan=False,
                )
                target.flush()
                os.fsync(target.fileno())
                name.replace(self.path)
            finally:
                name.unlink(missing_ok=True)

    def read(self, identity, eligible):
        if not self.path.exists():
            return {}
        try:
            fd = os.open(self.path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except FileNotFoundError:
            return {}
        except OSError:
            raise Refusal("private_cache_path_required") from None
        with os.fdopen(fd, "rb") as file:
            body = file.read(32_000_001)
        try:
            data = json.loads(body) if len(body) <= 32_000_000 else {}
        except (ValueError, RecursionError):
            data = {}
        if (
            type(data) is not dict
            or data.get("version") != VERSION
            or data.get("identity") != seal(identity)
            or type(data.get("vectors")) is not dict
        ):
            self.path.unlink(missing_ok=True)
            return {}
        vectors = {
            key: value for key, value in data["vectors"].items() if key in eligible
        }
        try:
            if len(vectors) != len(data["vectors"]):
                self.replace(identity, vectors)
            elif any(
                type(vector) is not list
                or not 1 <= len(vector) <= 512
                or any(
                    type(value) not in (int, float) or not -1e6 <= value <= 1e6
                    for value in vector
                )
                for vector in vectors.values()
            ):
                raise Refusal("invalid_feature_cache")
        except Refusal:
            self.path.unlink(missing_ok=True)
            return {}
        return vectors
