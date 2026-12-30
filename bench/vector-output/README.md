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
