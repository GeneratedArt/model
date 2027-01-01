# Editable form grammar

Issue [#235](https://github.com/GeneratedArt/model/issues/235). Original diagrams use a bounded
operator set for proportion, axis, grid, viewpoint, mass, repetition, line weight, material, light,
negative space, texture, ornament, gesture, hierarchy and rhythm. Required controls and artist locks
refuse incompatible edits. Receipts record the exact controls and distinguish an original drawing
from a historically reviewed observation.

The same original courtyard marker yields axial, offset and serial compositions with the same
palette. A historical binding needs an eligible reviewed observation and compatible operator.
Contemporary blends remain explicitly labelled. Geometry, calculated cut parts and optical previews
carry no construction approval.

Run `python3 -B labs/viewpoint-studies/studio.py --output /path/to/new-study`. The output is editable
SVG plus a versioned receipt. Use the previous recipe and effective withdrawal list to roll back.

Use `editable.operator_contract()` for bounds, affected layers and dependencies.
`compare_edit(recipe, "light", 3)` returns a new recipe and a geometry receipt. On the fixed
courtyard marker, light changes the measured band count and leaves outline, text and camera
geometry alone. A locked light count and a conflicting edit raise
`protected_control_conflict`. Keep the initial recipe to replay or roll back. The comparative
bundle runs one nearby-value ablation against each of the 15 operators in all three profiles,
records measured changes and lists all affected primitive IDs.
