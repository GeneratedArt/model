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

The phrase decoder also handles repeated objects in a row, inside an open frame, stacked on a pedestal and to an explicitly named viewer or object left. Review object dimensions, spacing and the anchor dimensions before synthesis. These are bounded English patterns. Unsupported phrasing and unstated reference axes remain unresolved. The assembled graph checks true containment in a rotated anchor's local frame, support and projected bounds before exporting. A perspective-tilted flat poster still fails the depth test.

`deliverScene` returns the editable parameter map, four camera bookmarks, a twelve-pose turntable, three orthographic visibility reports and the same reports after GLB exchange. Parent layout and procedural history remain in the editable graph. The file preserves a flattened world offset and Y rotation as explicit node transforms. Use the [study exporter](../architectural-forms/README.md) to reproduce **Framed Fins**. Its original local object proposal fixture validates the brief binding, exact digest, size envelope and depth before comparing painted-pixel and triangle counts with the procedural baseline. It runs no object-generation model. A missing model approval blocks that follow-up.

Move one part with the current scene digest and its stable ID. A locked descendant, violated spatial relationship or stale digest refuses the operation. Use the returned inverse and current digest to restore that edit.
