# Neutral craft diagrams

Issue [#248](https://github.com/GeneratedArt/model/issues/248). The original compass star and
alternating crossing diagram are construction exercises. The record for a prestige cloth from
Ghana describes edge-joined narrow woven bands. The Indonesian sarong record identifies batik.
The Early Islamic textile record concerns a particular embroidery. These are separate technical
and cultural contexts. Ceremonial or source-specific motif requests are refused.

The neutral repeat requires even warp and weft counts. Every crossing has an explicit overpass
and the strips meet opposite edges. Missing overpasses, exchanged axes and odd counts fail.
Withdrawn context is removed from the citation trace without changing neutral fixture geometry.
Manually confirm fabrication suitability before using a construction diagram.

Produce the diagrams with `python3 -B labs/viewpoint-studies/studio.py --output /path/to/new-study`.
Restore the previous tile recipe for rollback.

The [shared recipe](../viewpoint-studies/README.md) maps synthetic event density to alternating
lane spacing and a slower phase to palette rhythm. Neither changes over-under parity. The
repeat artifact exports editable warp, weft, mask and overpass marks. The verifier checks the
actual lane intersection, overpass span, seam orientation and strip count. Moving a correctly
oriented overpass away from its intersection by one unit is a counterexample. To restore
uniform spacing, use zero for `baseSpacing` and `spacingGain`. Turn off `colorRhythm` or replay
the saved JSON to restore the earlier palette assignment.

The public context trace compares individual records. It distinguishes narrow-band assembly in
the Ghanaian Asante prestige-cloth record, resist-dyed cotton and a border in the Javanese sarong
record, a linen square with a bird and enclosing shapes in the early Islamic record, and a
printed lattice in the later Treillage paper record. The Met's geometric-pattern essay is a
research lead for compass constructions. The neutral polygon and modern over-under assembly
use independently specified geometry. Context references are citation-only. Ceremonial,
disputed or uncertain uses require human review. A withdrawn source is removed from the trace
and does not change neutral geometry.
