"""Offline derivative policy receipts and integer print allocation, version 1."""

from dataclasses import asdict, dataclass
from datetime import datetime
import hashlib
import json
import re

VERSION = "creative-rights/2"
BPS = 10_000
U256 = (1 << 256) - 1
PRINT_MAX = (1 << 63) - 1
ACTIONS = {
    "derivative": frozenset({"transform"}),
    "print": frozenset({"physical-reproduction"}),
    "mint-simulation": frozenset({"redistribute", "commercial-publication"}),
}
TOKEN = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}")
DIGEST = re.compile(r"sha256:[a-f0-9]{64}")


class Refusal(ValueError):
    """Stable policy refusal."""


def _seal(value):
    canonical = json.dumps(
        value, sort_keys=True, separators=(",", ":"), allow_nan=False
    )
    return "sha256:" + hashlib.sha256(canonical.encode()).hexdigest()


def _instant(value):
    if (
        not isinstance(value, str)
        or re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z", value) is None
    ):
        raise Refusal("invalid_time")
    try:
        datetime.fromisoformat(value)
    except ValueError:
        raise Refusal("invalid_time") from None
    return value


@dataclass(frozen=True)
class Decision:
    subject: str
    revision: str
    purpose: str
    territory: str
    policy: str
    graph_digest: str
    digest: str
    outcome: str
    evaluated_at: str
    expires_at: str | None


@dataclass(frozen=True)
class Model:
    subject: str
    release: str
    artifact: str
    license_revision: str | None
    training_source_provenance: str
    artist_approval: str | None


@dataclass(frozen=True)
class RightsRequest:
    action: str
    release: str
    territory: str
    at: str
    artwork: tuple[str, str]
    assets: tuple[tuple[str, str], ...]
    commercial: bool = False


def dependency_digest(subject, revision, purpose):
    """Opaque exact dependency reference used for historical withdrawal review."""
    if not all(isinstance(part, str) and TOKEN.fullmatch(part) for part in (subject, revision, purpose)):
        raise Refusal("input_identity")
    return _seal(["creative-rights-dependency/1", subject, revision, purpose])


def withdrawal_impact(receipts, withdrawn, verify_receipt):
    """Classify sealed historical receipts without granting new use or changing them."""
    if len(receipts) > 1024 or len(withdrawn) > 1024 or any(
        not isinstance(value, str) or not DIGEST.fullmatch(value) for value in withdrawn
    ):
        raise Refusal("withdrawal_scope")
    affected, unavailable, seen = [], 0, set()
    for receipt in receipts:
        if not isinstance(receipt, dict):
            unavailable += 1
            continue
        claimed = receipt.get("digest")
        body = {key: value for key, value in receipt.items() if key != "digest"}
        inputs = body.get("inputBindings")
        if (
            body.get("version") != VERSION
            or not isinstance(claimed, str)
            or not DIGEST.fullmatch(claimed)
            or not isinstance(inputs, list)
            or len(inputs) > 256
            or not all(isinstance(value, str) and DIGEST.fullmatch(value) for value in inputs)
        ):
            unavailable += 1
            continue
        try:
            verified = _seal(body) == claimed and verify_receipt(receipt) is True
        except (ValueError, TypeError, RecursionError, OSError):
            verified = False
        if not verified:
            unavailable += 1
            continue
        if claimed in seen:
            continue
        seen.add(claimed)
        if set(inputs).intersection(withdrawn):
            affected.append(claimed)
    return {
        "version": "creative-rights-impact/1",
        "affected": sorted(affected),
        "revalidationRequired": unavailable,
        "newUseAuthorized": False,
    }


def assess(
    request,
    model,
    decisions,
    *,
    expected_policy,
    expected_graph,
    verify,
    chain_available=False,
    verify_model=None,
):
    """Verify exact rights receipts through an injected independent decision reader."""
    _instant(request.at)
    if (
        request.action not in ACTIONS
        or not TOKEN.fullmatch(request.territory)
        or not TOKEN.fullmatch(request.release)
    ):
        raise Refusal("unknown_candidate")
    if len(decisions) > 256 or len(request.assets) > 32:
        raise Refusal("candidate_bounds")
    obligations = set(ACTIONS[request.action])
    if request.commercial:
        obligations.add("commercial")
    inputs = (request.artwork, *request.assets)
    if model is not None:
        inputs += ((model.subject, model.artifact),)
    if any(
        not TOKEN.fullmatch(subject) or not TOKEN.fullmatch(revision)
        for subject, revision in inputs
    ):
        raise Refusal("input_identity")
    required = {
        (subject, revision, purpose)
        for subject, revision in inputs
        for purpose in obligations
    }
    by_use = {}
    for value in decisions:
        use = value.subject, value.revision, value.purpose
        if use in by_use:
            raise Refusal("conflicting_decision")
        by_use[use] = value
    blocked = set()
    if model is not None:
        if model.release != request.release:
            blocked.add("release_mismatch")
        if (
            not isinstance(model.license_revision, str)
            or not TOKEN.fullmatch(model.license_revision)
            or model.training_source_provenance != "independently-reviewed"
            or model.artist_approval is None
            or not DIGEST.fullmatch(model.artist_approval)
            or verify_model is None
            or verify_model(model, request.territory, request.at) is not True
        ):
            blocked.add("model_terms_pending")
    observed = []
    for key in sorted(required):
        evidence = by_use.get(key)
        if evidence is None:
            blocked.add("rights_unavailable")
            continue
        if (
            evidence.territory != request.territory
            or evidence.policy != expected_policy
            or evidence.graph_digest != expected_graph
            or not DIGEST.fullmatch(evidence.digest)
            or _instant(evidence.evaluated_at) > request.at
            or (
                evidence.expires_at is not None
                and _instant(evidence.expires_at) <= request.at
            )
            or verify(evidence) is not True
        ):
            blocked.add("rights_stale")
            continue
        observed.append(evidence.digest)
        if evidence.outcome != "eligible":
            blocked.add("rights_withheld")
    if request.action == "mint-simulation" and chain_available is not True:
        blocked.add("chain_state_unavailable")
    body = {
        "version": VERSION,
        "evidenceClass": "synthetic",
        "action": request.action,
        "release": request.release,
        "candidateDigest": _seal(asdict(request)),
        "modelDigest": _seal(asdict(model)) if model is not None else None,
        "policyBasis": expected_policy,
        "rightsGraph": expected_graph,
        "decisions": sorted(set(observed)),
        "inputBindings": sorted(dependency_digest(*key) for key in required),
        "outcome": "withhold" if blocked else "eligible-for-simulation",
        "reasons": sorted(blocked),
    }
    return {**body, "digest": _seal(body)}


@dataclass(frozen=True)
class PrintTerms:
    revision: str
    release: str
    currency: str
    split: tuple[tuple[str, int], ...]
    remainder_to: str
    signed_terms: str | None


@dataclass(frozen=True)
class Order:
    release: str
    terms_digest: str
    currency: str
    minor_units: int
    refunded_minor_units: int
    rights_digest: str


def print_terms_digest(terms: PrintTerms):
    return _seal(asdict(terms))


def print_allocations(
    order,
    terms,
    rights,
    *,
    confirm_terms,
    confirm_rights,
    valid_payees,
    disputed=frozenset(),
):
    """Evaluate the exact agreed print terms frozen on an order. No cash or token balance is used."""
    if terms is None or not (
        terms.signed_terms is not None
        and DIGEST.fullmatch(terms.signed_terms)
        and confirm_terms(terms) is True
    ):
        return {"outcome": "terms_pending", "allocations": []}
    if (
        order.terms_digest != print_terms_digest(terms)
        or order.release != terms.release
        or order.currency != terms.currency
    ):
        return {"outcome": "terms_pending", "allocations": []}
    if not isinstance(rights, dict):
        return {"outcome": "rights_pending", "allocations": []}
    basis = {key: value for key, value in rights.items() if key != "digest"}
    if (
        rights.get("version") != VERSION
        or rights.get("action") != "print"
        or rights.get("release") != order.release
        or rights.get("digest") != order.rights_digest
        or _seal(basis) != order.rights_digest
        or rights.get("outcome") != "eligible-for-simulation"
        or confirm_rights(rights) is not True
    ):
        return {"outcome": "rights_pending", "allocations": []}
    if not re.fullmatch(r"[A-Z]{3}", order.currency):
        raise Refusal("currency_unit")
    gross, refunds = order.minor_units, order.refunded_minor_units
    if (
        type(gross) is not int
        or type(refunds) is not int
        or not 0 <= refunds <= gross <= PRINT_MAX
    ):
        raise Refusal("amount_bounds")
    payees = dict(terms.split)
    if (
        len(payees) != len(terms.split)
        or not 1 <= len(payees) <= 16
        or terms.remainder_to not in payees
    ):
        raise Refusal("invalid_split")
    if (
        any(type(rate) is not int or not 0 <= rate <= BPS for rate in payees.values())
        or sum(payees.values()) != BPS
    ):
        raise Refusal("split_sum")
    if not payees.keys() <= valid_payees or payees.keys() & disputed:
        return {"outcome": "allocation_pending", "allocations": []}
    available = gross - refunds
    amounts = {payee: available * rate // BPS for payee, rate in sorted(payees.items())}
    amounts[terms.remainder_to] += available - sum(amounts.values())
    return {
        "outcome": "synthetic-print-allocation",
        "unit": "minor-units",
        "currency": order.currency,
        "net": available,
        "allocations": list(amounts.items()),
        "termsDigest": order.terms_digest,
    }


def verify_token_signal(wei: int, basis_points: int, independent_amount: int | None):
    """Check a quote against an independent #31 oracle fixture, with wei isolated from print terms."""
    if (
        type(wei) is not int
        or type(basis_points) is not int
        or not 0 <= wei <= U256
        or not 0 <= basis_points <= BPS
    ):
        raise Refusal("token_unit")
    product = wei * basis_points
    if product > U256:
        raise Refusal("wei_overflow")
    if type(independent_amount) is not int or independent_amount != product // BPS:
        raise Refusal("independent_oracle_required")
    return {
        "outcome": "verified-synthetic-token-signal",
        "unit": "wei",
        "amount": independent_amount,
    }
