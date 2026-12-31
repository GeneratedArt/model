"""Purpose-bound in-memory admission for original synthetic activity fixtures."""

from dataclasses import dataclass
from math import isfinite

from art_inputs import Dataset, InputError, NUMERIC, integer, number, token


@dataclass(frozen=True)
class Grant:
    subject: str
    artwork: str
    source: str
    version: int
    expires_us: int
    purposes: frozenset[str]


@dataclass(frozen=True)
class Derivation:
    artwork: str
    receipts: tuple[tuple[str, int], ...]


class Session:
    def __init__(self, account: str):
        self._account = token(account)
        self._grants: dict[str, Grant] = {}
        self._seen: dict[str, int] = {}

    def admit(
        self, source: Dataset, grant: Grant, artwork: str, now_us: int
    ) -> Derivation:
        integer(now_us)
        version = integer(grant.version, 1)
        if (
            source.evidence_class != "synthetic"
            or grant.subject != self._account
            or grant.source != source.source.id
            or grant.artwork != token(artwork)
            or integer(grant.expires_us, 1) <= now_us
            or not isinstance(grant.purposes, frozenset)
            or "preview" not in grant.purposes
            or not grant.purposes <= {"preview", "derive", "save", "share"}
            or version <= self._seen.get(grant.source, 0)
        ):
            raise InputError("consent_denied")
        self._seen[grant.source] = version
        self._grants[grant.source] = grant
        return Derivation(artwork, ((grant.source, version),))

    def revoke(self, source: str) -> None:
        self._grants.pop(token(source), None)

    def verify(self, lineage: Derivation, purpose: str, now_us: int) -> None:
        integer(now_us)
        if not lineage.receipts or purpose not in {
            "preview",
            "derive",
            "save",
            "share",
        }:
            raise InputError("purpose_denied")
        for source, version in lineage.receipts:
            grant = self._grants.get(source)
            if (
                grant is None
                or grant.version != version
                or grant.artwork != lineage.artwork
                or grant.expires_us <= now_us
                or purpose not in grant.purposes
            ):
                raise InputError("consent_denied")

    def combine(self, parts: tuple[Derivation, ...], now_us: int):
        if not parts or len({part.artwork for part in parts}) != 1:
            raise InputError("lineage_mismatch")
        for part in parts:
            self.verify(part, "derive", now_us)
        return Derivation(
            parts[0].artwork,
            tuple(sorted({r for part in parts for r in part.receipts})),
        )


def split_features(dataset: Dataset, expected: int) -> dict:
    integer(expected, 1, 200)
    if (
        dataset.kind != "series"
        or len(dataset.channels) != 1
        or dataset.channels[0].dimension != "speed"
        or len(dataset.payload) != expected
    ):
        raise InputError("split_contract")
    values, states = [], []
    for row in dataset.payload:
        value = row.sample.value
        if row.sample.status not in NUMERIC or row.sample.status == "stale":
            values.append(None)
            states.append(row.sample.status)
        else:
            speed = number(value[0], 35)
            if speed < 0:
                raise InputError("split_speed")
            values.append(round(speed / 35, 9))
            states.append("rest" if speed == 0 else row.sample.status)
    gaps = [i for i, v in enumerate(values) if v is None]
    verdict = (
        "unresolved_gap"
        if len(gaps) > 1 or (gaps and gaps[0] in {0, expected - 1})
        else "supported"
    )
    return {
        "version": 1,
        "evidenceClass": "synthetic",
        "controls": values,
        "states": states,
        "coverage": (expected - len(gaps)) / expected,
        "gapVerdict": verdict,
        "orderable": False,
    }


def public_status(allowed: bool) -> dict:
    return {
        "version": 1,
        "evidenceClass": "synthetic",
        "status": "available" if allowed else "unavailable",
        "orderable": False,
    }


def quantize_private(values: list[float], block: int = 8) -> list[int]:
    """An illustrative disclosure reduction, without any anonymity assertion."""
    integer(block, 8, 256)
    if not values or len(values) % block or len(values) > 16_384:
        raise InputError("privacy_window")
    if any(
        type(v) not in (int, float) or not isfinite(v) or not 0 <= v <= 1
        for v in values
    ):
        raise InputError("privacy_range")
    return [
        min(3, int(4 * sum(values[i : i + block]) / block))
        for i in range(0, len(values), block)
    ]
