# Editable semantic scenes

Issue [#273](https://github.com/GeneratedArt/model/issues/273). Run `pnpm test labs/concept-scenes`.
The bounded phrase decoder recognizes “three translucent fins around an empty chamber”, then asks
the structured interface for reviewed dimensions, spacing and clearance. It consumes an approved
CreativeBrief revision. Contradictory counts, unresolved scale, occupied negative space and missing
materials prevent synthesis. Viewer-left in the front view uses world X. Object-left uses the reference
object's local X.

The editable graph carries stable IDs, physical units, parent positions and rotations, object bounds,
materials and relations. The procedural baseline assembles scoped primitives and glTF output.
Independent orthographic visibility evaluates front, side and top triangle coverage. The proof
reports nearest-surface visibility. Transparent ordering, camera motion and locally generated object
proposals need separate observations or authorization. A planar poster fails the multi-view gate.
A digest-bound move has an inverse and preserves locked descendants.
