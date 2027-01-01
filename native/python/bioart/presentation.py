"""Private observation windows and deliberately coarse synthetic release material."""

from dataclasses import dataclass, field
from math import fsum

from art_inputs import InputError, integer, number
from bioart import Derivation, Session


@dataclass(frozen=True)
class CoarseScore:
    levels: tuple[int | None, ...] = field(repr=False)
    _lineage: Derivation = field(repr=False)

    def receipt(self):
        return {
            "version": 1,
            "evidenceClass": "synthetic",
            "timing": "fixed-presentation-grid",
            "orderable": False,
            "slots": len(self.levels),
            "maskedSlots": sum(level is None for level in self.levels),
        }


def coarse_portrait(session: Session, lineage: Derivation, dataset, now_us, *, channel, bounds, block_size=8):
    """Emit four artistic levels and masks on a new time grid. Retain no source times."""
    if dataset.kind != "series" or dataset.source.source_class != "biological":
        raise InputError("biological_fixture_required")
    channel = integer(channel, 0, len(dataset.channels) - 1)
    block = integer(block_size, 8, 256)
    if type(bounds) is not tuple or len(bounds) != 2:
        raise InputError("range_bounds")
    lo, hi = map(number, bounds)
    rows = session.selection(lineage, dataset, now_us)
    if lo >= hi:
        raise InputError("range_order")
    if len(rows) < block or len(rows) > block * 120 or len(rows) % block:
        raise InputError("privacy_window")
    levels = []
    for i in range(0, len(rows), block):
        samples = [row.sample for row in rows[i:i + block]]
        valid = all(sample.value is not None and sample.status in {"value", "estimated"} for sample in samples)
        if not valid:
            levels.append(None)
            continue
        selected = [sample.value[channel] for sample in samples]
        if any(not lo <= value <= hi for value in selected):
            levels.append(None)
            continue
        normalized = (fsum(selected) / block - lo) / (hi - lo)
        levels.append(min(3, max(0, int(normalized * 4))))
    return CoarseScore(tuple(levels), lineage)


def access_portrait(session, score, purpose, now_us):
    """Revalidate the selected purpose at the disclosure boundary."""
    if purpose not in {"preview", "save", "share"}:
        raise InputError("purpose_denied")
    session._verify(score._lineage, purpose, now_us, scoped=True)
    return score.levels, score.receipt()


def preview_events(session, lineage, dataset, now_us):
    """Local-only comparison of admitted event times. Never serialized by the renderer."""
    session._verify(lineage, "preview", now_us, scoped=True)
    if dataset.kind != "series" or dataset.source.source_class != "biological":
        raise InputError("biological_fixture_required")
    return tuple(
        row.at_us for row in session.selection(lineage, dataset, now_us)
        if row.sample.status == "value"
    )
