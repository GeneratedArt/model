# Vector and plotter proof

Issue [#211](https://github.com/GeneratedArt/model/issues/211). Run `pnpm test bench/vector-output`.
Version 1 accepts bounded structured line, quadratic and cubic paths in millimetres. Original curve
commands stay in editable SVG. Flattened proofs have a declared tolerance. An even-odd hole
remains open after a mirrored transform. A localized raster tile can be compared exactly with its
neighbour in the overlap region.

The fixture font uses original glyph outlines, explicit direction, fixed baseline and kerning.
Combining E acute and a bounded right-to-left sample have stable positions. Unsupported shaping,
unlicensed outlines and font embedding are refused. Plotter travel and lift counts follow declared
pen order. Crop, bleed and colour-profile intent accompany the result. Physical printing and
general-purpose text shaping require their own qualified profiles. Restore the source path and
prior output digest to roll back.

### Editable layered compositions

`exportComposition` builds an SVG with paper, individual bands and a focal mark in named
groups. The editing controls use a 24 × 16 modular grid. Margin, band count, rhythm, focal
width and horizontal balance are independent within the grid's explicit fit bound.
Objective outputs give uncovered area, normalized centroid, focal share, bilateral symmetry
and sRGB contrast. Palette edits preserve the geometry digest. A bilateral layout with a
nonzero balance is refused.

`compositionTile` applies page-coordinate sampling at 36–600 DPI. At 600 DPI the
25.4 mm composition has a 600 × 400 raster. Overlap is clipped at the page boundary and the
interior crop is recorded separately. The three closed proof sizes compare tiled interiors
and overlap to a hand-coded whole-frame reference. The Chromium lane also compares actual SVG
pixels and queries focal geometry independently. Browser capture rounds the physical extent to
the declared pixel dimensions. Output defaults to an opaque sRGB screen proof.

The technical vector tile now includes open strokes in addition to fills. Stroke sampling
uses the SVG 0.2 mm local width, butt caps and default miter limit in local coordinates before
applying affine transforms. Type outlines retain their baseline, reserve headroom for the
synthetic acute mark, and expose an outline digest. The font has a limited explicit-direction
alphabet and no embedding lane. Rollback restores the prior proof and outline methods.

`composeType` sets line measure, physical alignment, hierarchy and leading from bounded
explicit-direction runs. The resulting SVG has independently editable line groups.
A line that exceeds the measure reports overflow and preserves the source text.
