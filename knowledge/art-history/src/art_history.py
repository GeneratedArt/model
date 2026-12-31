"""A small, offline evidence graph. Editorial, review and permission states stay distinct."""

from __future__ import annotations

from dataclasses import dataclass
import hashlib
import json
from pathlib import Path
import re
from typing import Literal
import unicodedata
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parents[1]
TOKEN = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
LOCALE = re.compile(r"[a-z]{2,3}(?:-[A-Z]{2})?")
SHA = re.compile(r"[0-9a-f]{64}")
REV = re.compile(r"[0-9a-f]{40,64}")
KINDS = frozenset(
    {
        "period",
        "movement",
        "place",
        "community",
        "technique",
        "material",
        "school",
        "building",
        "work",
        "creator",
        "principle",
    }
)
RELATIONS = frozenset(
    {
        "work-credit",
        "object-date",
        "object-medium",
        "object-technique",
        "catalogue-classification",
        "historical-context",
        "documented-influence",
        "comparison",
        "creative-interpretation",
    }
)
METADATA = {
    "work-credit": r"\$\.(?:contributors\[\d+\]\.fc|participants\[\d+\]\.person_name)",
    "object-date": r"\$\.(?:date|dateText|dateRange)",
    "object-medium": r"\$\.medium",
    "object-technique": r"\$\.description",
    "catalogue-classification": r"\$\.(?:movements\[\d+\]\.name|title)",
}
CONTEXTS = frozenset({"ordinary", "context-sensitive", "uncertain"})


class Refusal(ValueError):
    """Stable rule code."""


def closed(value, names):
    if type(value) is not dict or set(value) != set(names.split()):
        raise Refusal("record_fields")
    return value


def array(value, lo=0, hi=4096):
    if type(value) is not list or not lo <= len(value) <= hi:
        raise Refusal("record_count")
    return value


def token(value):
    if type(value) is not str or len(value) > 80 or TOKEN.fullmatch(value) is None:
        raise Refusal("record_id")
    return value


def label(value, limit=320):
    if (
        type(value) is not str
        or not 1 <= len(value) <= limit
        or value != value.strip()
        or any(unicodedata.category(c) in {"Cc", "Cf", "Cs"} for c in value)
    ):
        raise Refusal("record_text")
    return value


def choice(value, options, code):
    if type(value) is not str or value not in options:
        raise Refusal(code)
    return value


def unique(result, key):
    index = {}
    for record in result:
        name = key(record)
        if name in index:
            raise Refusal("duplicate_record")
        index[name] = record
    return index


def integer(value, low=-10000, high=2500):
    if type(value) is not int or not low <= value <= high:
        raise Refusal("year_bound")
    return value


def flag(value):
    if type(value) is not bool:
        raise Refusal("invalid_flag")
    return value


def locale(value):
    if type(value) is not str or LOCALE.fullmatch(value) is None:
        raise Refusal("language_tag")
    return value


def url(value):
    try:
        parsed = urlparse(label(value))
        port = parsed.port
    except ValueError:
        raise Refusal("public_locator_required") from None
    if (
        parsed.scheme != "https"
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
        or port is not None
        or parsed.hostname in {"drive.google.com", "docs.google.com"}
    ):
        raise Refusal("public_locator_required")
    return value


def _pairs(items):
    output = dict(items)
    if len(output) != len(items):
        raise Refusal("duplicate_field")
    return output


def read_json(path: Path):
    with path.open("rb") as stream:
        raw = stream.read(1_048_577)
    if len(raw) > 1_048_576:
        raise Refusal("manifest_budget")

    def invalid_constant(_):
        raise Refusal("invalid_number")

    try:
        return json.loads(
            raw, object_pairs_hook=_pairs, parse_constant=invalid_constant
        )
    except Refusal:
        raise
    except (ValueError, RecursionError):
        raise Refusal("invalid_json") from None


def _normal(text):
    return "".join(
        ch
        for ch in unicodedata.normalize("NFKD", text.casefold())
        if not unicodedata.combining(ch)
    )


def _words(text):
    return frozenset(re.findall(r"[^\W_]+", _normal(text), re.UNICODE)) - {
        "a",
        "an",
        "the",
        "at",
        "under",
        "with",
        "on",
        "of",
        "by",
        "for",
        "and",
        "le",
        "la",
        "les",
        "de",
        "et",
        "du",
        "un",
        "una",
        "del",
        "y",
        "en",
    }


@dataclass(frozen=True)
class DateRange:
    start: int
    end: int
    approximate: bool


def period(value):
    if value is None:
        return None
    d = closed(value, "start end approximate")
    first, last = integer(d["start"]), integer(d["end"])
    if first > last:
        raise Refusal("date_order")
    return DateRange(first, last, flag(d["approximate"]))


@dataclass(frozen=True)
class Source:
    id: str
    organisation: str
    title: str
    url: str
    language: str
    access: Literal["read", "unavailable"]
    scope: Literal["object-record", "historical-text", "technical", "policy"]
    revision: str | None
    content_digest: str | None
    permission: Literal["cite-only", "restricted"]

    @classmethod
    def parse(cls, raw):
        row = closed(
            raw,
            "id organisation title url language access scope revision contentDigest permission",
        )
        access = choice(row["access"], {"read", "unavailable"}, "source_access")
        permission = choice(
            row["permission"], {"cite-only", "restricted"}, "source_permission"
        )
        uri = url(row["url"])
        if access == "read":
            revision, digest = row["revision"], row["contentDigest"]
            if (
                type(revision) is not str
                or REV.fullmatch(revision) is None
                or type(digest) is not str
                or SHA.fullmatch(digest) is None
            ):
                raise Refusal("source_revision_missing")
            if revision not in urlparse(uri).path.split("/"):
                raise Refusal("locator_revision_mismatch")
        elif row["revision"] is not None or row["contentDigest"] is not None:
            raise Refusal("invented_source_check")
        return cls(
            token(row["id"]),
            label(row["organisation"]),
            label(row["title"]),
            uri,
            locale(row["language"]),
            access,
            choice(
                row["scope"],
                {"object-record", "historical-text", "technical", "policy"},
                "source_scope",
            ),
            row["revision"],
            row["contentDigest"],
            permission,
        )


@dataclass(frozen=True)
class Entity:
    id: str
    kind: str
    names: tuple[tuple[str, tuple[str, ...]], ...]
    dates: DateRange | None

    @classmethod
    def parse(cls, raw):
        row = closed(raw, "id kind names dates")
        if (
            type(row["names"]) is not dict
            or not 1 <= len(row["names"]) <= 8
            or "en" not in row["names"]
        ):
            raise Refusal("language_labels")
        names = tuple(
            sorted(
                (locale(k), tuple(label(x, 120) for x in array(v, 1, 6)))
                for k, v in row["names"].items()
            )
        )
        return cls(
            token(row["id"]),
            choice(row["kind"], KINDS, "entity_kind"),
            names,
            period(row["dates"]),
        )

    def name(self, language):
        names = dict(self.names)
        return names.get(language, names["en"])[0]


@dataclass(frozen=True)
class Span:
    source: str
    locator: str


@dataclass(frozen=True)
class Claim:
    id: str
    subject: str
    relation: str
    object: str | None
    place: str
    medium: str
    date: DateRange | None
    note: str
    spans: tuple[Span, ...]
    author: str
    context: str
    exclusive_group: str | None

    @classmethod
    def parse(cls, raw):
        row = closed(
            raw,
            "id subject relation object place medium date note spans author context exclusiveGroup",
        )
        spans = tuple(
            Span(token(span["source"]), label(span["locator"]))
            for span in (closed(v, "source locator") for v in array(row["spans"], 1, 6))
        )
        unique(spans, lambda span: span.source)
        obj = None if row["object"] is None else token(row["object"])
        relation = choice(row["relation"], RELATIONS, "claim_relation")
        if (
            relation in {"documented-influence", "work-credit", "comparison"}
            and obj is None
        ):
            raise Refusal("claim_object_required")
        return cls(
            token(row["id"]),
            token(row["subject"]),
            relation,
            obj,
            token(row["place"]),
            token(row["medium"]),
            period(row["date"]),
            label(row["note"]),
            spans,
            token(row["author"]),
            choice(row["context"], CONTEXTS, "claim_context"),
            None if row["exclusiveGroup"] is None else token(row["exclusiveGroup"]),
        )


@dataclass(frozen=True)
class Review:
    claim: str
    reviewer: str
    digest: str
    verdict: str

    @classmethod
    def parse(cls, raw):
        v = closed(raw, "claim reviewer digest verdict")
        if type(v["digest"]) is not str or SHA.fullmatch(v["digest"]) is None:
            raise Refusal("review_digest")
        return cls(
            token(v["claim"]),
            token(v["reviewer"]),
            v["digest"],
            choice(
                v["verdict"],
                {"approve", "dispute", "context-approve"},
                "review_verdict",
            ),
        )


class Graph:
    def __init__(self, *, sources, entities, claims, reviews, withdrawals=()):
        self.sources = unique(map(Source.parse, array(sources)), lambda s: s.id)
        self.entities = unique(map(Entity.parse, array(entities)), lambda e: e.id)
        self.claims = unique(map(Claim.parse, array(claims)), lambda c: c.id)
        self.reviews = tuple(map(Review.parse, array(reviews)))
        self._withdrawn = set()
        for c in self.claims.values():
            if (
                c.subject not in self.entities
                or (c.object is not None and c.object not in self.entities)
                or c.place not in self.entities
                or self.entities[c.place].kind != "place"
                or c.medium not in self.entities
                or self.entities[c.medium].kind != "material"
            ):
                raise Refusal("dangling_entity")
            if any(s.source not in self.sources for s in c.spans):
                raise Refusal("dangling_source")
        for r in self.reviews:
            if r.claim not in self.claims or self.claims[r.claim].author == r.reviewer:
                raise Refusal("review_not_independent")
        unique(self.reviews, lambda r: (r.claim, r.reviewer, r.digest, r.verdict))
        for source in withdrawals:
            self.withdraw(source)

    @classmethod
    def load(cls, root=ROOT / "fixtures", withdrawals=()):
        return cls(
            **{
                k: read_json(root / (k + ".json"))
                for k in ("sources", "entities", "claims", "reviews")
            },
            withdrawals=withdrawals,
        )

    def digest(self, claim_id):
        from dataclasses import asdict

        if claim_id not in self.claims:
            raise Refusal("unknown_claim")
        c = self.claims[claim_id]
        ids = {c.subject, c.place, c.medium}
        if c.object is not None:
            ids.add(c.object)
        payload = {
            "schema": "history-claim/1",
            "claim": asdict(c),
            "subjects": {key: asdict(self.entities[key]) for key in sorted(ids)},
            "sources": [asdict(self.sources[s.source]) for s in c.spans],
        }
        return hashlib.sha256(
            json.dumps(
                payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")
            ).encode()
        ).hexdigest()

    def withdraw(self, source_id):
        if source_id not in self.sources:
            raise Refusal("unknown_source")
        self._withdrawn.add(source_id)
        return tuple(
            sorted(
                c.id
                for c in self.claims.values()
                if any(s.source == source_id for s in c.spans)
            )
        )

    def withdrawals(self):
        return tuple(sorted(self._withdrawn))

    def resolve(self, name):
        key = _normal(label(name, 120))
        return tuple(
            sorted(
                e.id
                for e in self.entities.values()
                if any(_normal(alias) == key for _, local in e.names for alias in local)
            )
        )

    def _active(self, c):
        return all(
            s.source not in self._withdrawn
            and self.sources[s.source].permission == "cite-only"
            for s in c.spans
        )

    def _supported(self, c):
        sources = [self.sources[s.source] for s in c.spans]
        if not all(s.access == "read" for s in sources):
            return False
        if c.relation in METADATA:
            return self.entities[c.subject].kind == "work" and any(
                source.scope == "object-record"
                and re.fullmatch(METADATA[c.relation], span.locator)
                for source, span in zip(sources, c.spans)
            )
        return any(s.scope == "historical-text" for s in sources)

    def state(self, claim_id):
        if claim_id not in self.claims:
            raise Refusal("unknown_claim")
        c = self.claims[claim_id]
        if not self._active(c):
            return "withdrawn"
        if c.relation in {"comparison", "creative-interpretation"}:
            return "interpretation"
        if not self._supported(c):
            return "candidate"
        if c.exclusive_group is not None and any(
            other.id != c.id
            and (other.subject, other.relation, other.exclusive_group)
            == (c.subject, c.relation, c.exclusive_group)
            and (other.object, other.place, other.date) != (c.object, c.place, c.date)
            and self._active(other)
            and self._supported(other)
            for other in self.claims.values()
        ):
            return "disputed"
        digest = self.digest(c.id)
        reviews = [r for r in self.reviews if r.claim == c.id and r.digest == digest]
        if any(r.verdict == "dispute" for r in reviews):
            return "disputed"
        approvals = {r.reviewer for r in reviews if r.verdict == "approve"}
        context = {r.reviewer for r in reviews if r.verdict == "context-approve"}
        if approvals and (
            c.context == "ordinary" or any(a != b for a in approvals for b in context)
        ):
            return "approved"
        return "source-checked"

    def citations(self, c):
        return [
            {
                "source": s.source,
                "url": self.sources[s.source].url,
                "locator": s.locator,
                "revision": self.sources[s.source].revision,
                "scope": self.sources[s.source].scope,
                "access": self.sources[s.source].access,
                "permission": "citation-only",
            }
            for s in c.spans
        ]

    def _result(self, c, status, language):
        from dataclasses import asdict

        entity = self.entities[c.subject]
        return {
            "id": c.id,
            "subject": entity.id,
            "label": entity.name(language),
            "relation": c.relation,
            "place": c.place,
            "medium": c.medium,
            "date": None if c.date is None else asdict(c.date),
            "status": status,
            "note": c.note,
            "citations": self.citations(c),
            "assetPermission": "none",
            "context": c.context,
        }

    def query(
        self,
        text="",
        *,
        language="en",
        place=None,
        medium=None,
        date=None,
        mode="facts",
        limit=10,
        relation=None,
    ):
        wanted = _words(label(text, 200)) if text else frozenset()
        locale(language)
        choice(mode, {"facts", "research"}, "query_mode")
        for pin, kind in [(place, "place"), (medium, "material")]:
            if pin is not None and (
                pin not in self.entities or self.entities[pin].kind != kind
            ):
                raise Refusal("query_entity")
        if relation is not None:
            choice(relation, RELATIONS, "claim_relation")
        integer(limit, 1, 40)
        if date is not None:
            integer(date)
        if text and not wanted:
            return {"outcome": "abstain", "records": []}
        makers = {}
        for credit in self.claims.values():
            if (
                credit.relation == "work-credit"
                and credit.object is not None
                and self._active(credit)
                and self._supported(credit)
                and (mode == "research" or self.state(credit.id) == "approved")
            ):
                makers.setdefault(credit.subject, []).append(
                    self.entities[credit.object]
                )
        scored = []
        for c in self.claims.values():
            if (
                (place is not None and place != c.place)
                or (medium is not None and medium != c.medium)
                or (relation is not None and relation != c.relation)
                or (
                    date is not None
                    and (c.date is None or not c.date.start <= date <= c.date.end)
                )
            ):
                continue
            status = self.state(c.id)
            if status == "withdrawn" or (mode == "facts" and status != "approved"):
                continue
            entities = [self.entities[c.subject], *makers.get(c.subject, ())]
            if c.object is not None:
                entities.append(self.entities[c.object])
            labels = [
                alias
                for entity in entities
                for _, aliases in entity.names
                for alias in aliases
            ]
            names = frozenset().union(*(_words(x) for x in labels))
            notes = _words(c.note + " " + c.relation + " " + c.place)
            score = 3 * len(wanted & names) + len(wanted & notes)
            if any(_normal(text) == _normal(alias) for alias in labels):
                score += 8
            if wanted and (
                score == 0 or len(wanted & (names | notes)) * 2 < len(wanted)
            ):
                continue
            scored.append((score, c.id, self._result(c, status, language)))
        scored.sort(key=lambda i: (-i[0], i[1]))
        return {
            "outcome": "found" if scored else "abstain",
            "records": [item[2] for item in scored[:limit]],
        }
