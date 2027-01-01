# Comparative original design systems

Issue [#247](https://github.com/GeneratedArt/model/issues/247). Six original profiles use the
same copy, palette and layout bounds. Compare repeat construction, curved structure, geometric
facets, workshop modules, spatial division and editorial grids. Editable SVG posters and repeat
tiles share the source density control with separate closed mesh parts saved as OBJ. The mesh models
are illustrative layouts and carry no fabrication approval.

The reference trace scopes individual catalogue evidence. The 1966 bookpaper and 1977 exhibition
poster are later records. The workshop drawing demonstrates a plan on paper. The profiles are
contemporary interpretations. Text remains editable in SVG in source reading order and uses
system-font fallback without bundling or outlining any font.

Run `python3 -B labs/viewpoint-studies/studio.py --output /path/to/new-study`; inspect
`poster-*.svg`, `tile-*.svg`, `object-*.obj` and the citation trace. Roll back by restoring density
and the earlier profile.

The shared recipe adds an original Constructivism comparison using diagonal module shapes on
the same editorial grid. It uses contemporary geometry with no historical attribution.
Every profile has a grayscale poster and comparison. The diagonal comparison substitutes
only the shape. The other comparisons use a reference layout with the same copy, palette,
sample and control settings. The title size and baseline move independently of the tile and
mesh. Mesh thickness changes only the object. Stroke and caption readability estimates use
the fixture palette and conservative ASCII text bounds. System font rendering varies by host.

Use the [shared recipe and replay command](../viewpoint-studies/README.md) to set grid, margin,
title size, baseline and thickness. Compare samples 0 and 5 for different data-driven repeat
densities. A mark outside the poster, a broken repeat join or an unapproved font is refused.
Rollback uses the previous recipe.
