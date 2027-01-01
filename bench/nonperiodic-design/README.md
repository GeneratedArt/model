# Nonperiodic mosaics and geometric ornaments

[#225](https://github.com/GeneratedArt/model/issues/225) provides finite patches and editable SVG. Use the [shared replay command](../algorithms/README.md#mathematical-art-studies) to render the original studies.

**Three Floors** is an SVG contact sheet with three constructions. Window drift edits the Ammann–Beenker patch. Scale, ornament marks and palette are independent controls. The clipped square, finite Penrose boundary and circular rim are visible composition choices. Geometry IDs identify cells and motif IDs identify overlay marks.

- **Ammann–Beenker** enumerates a bounded subset of the four-dimensional integer grid. The parallel axes project at 0°, 45°, 90° and 135°. The internal projection sends the centered unit cube to an octagonal acceptance window with an editable offset. Window ties use a half-open band with a `1e-10` tolerance. The projected cell is accepted when all four vertices lie inside the window and its centroid lies within the crop. Known interior cells and their edges remain identical when the enumeration expands for the supplied crop.
- **Penrose** subdivides Robinson triangles and pairs equal bases into thin and thick rhombs. The SVG keeps unmatched boundary triangles. It never extrapolates an infinite tiling.
- **Poincaré disk** reflects a right fundamental triangle of a valid hyperbolic triangle group. It deduplicates vertex sets and caps recursion, cell count and minimum size in image pixels. SVG path arcs retain the circular geodesics. Its finite coverage depends on the reflection depth and sampling cutoff.

**Recursive Lantern** uses a bounded binary branch construction with stable ancestry. The independent oracles check edge incidence and interior coverage against high-precision window inequalities, reject a periodic reference substitute, and check rhomb edges and disk reflections. The branch test checks length and ancestry at each iteration.

Revert the linked study change to roll back. [Cut and project](https://tilings.math.uni-bielefeld.de/glossary/cut-and-project/) · [Ammann–Beenker](https://tilings.math.uni-bielefeld.de/substitution/ammann-beenker/) · [Penrose rhombs](https://tilings.math.uni-bielefeld.de/substitution/penrose-rhomb/)
